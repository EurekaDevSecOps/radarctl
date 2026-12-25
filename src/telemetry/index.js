const pkg = require('../../package.json')
const { DateTime } = require("luxon")
const { jwtDecode } = require('jwt-decode')
const { Agent } = require('undici')

const resultsDispatcher = new Agent({
  headersTimeout: 15 * 60 * 1000,
  bodyTimeout: 15 * 60 * 1000
})

// Waiting times before each new attempt to upload the results.
const RETRY_DELAYS = [2 * 1000, 10 * 1000, 30 * 1000]
const isTemporaryStatus = (status) => status === 429 || status >= 500

class Telemetry {
  #EUREKA_AGENT_TOKEN = process.env.EUREKA_AGENT_TOKEN
  #USER_AGENT = `RadarCLI/${pkg.version} (${pkg.name}@${pkg.version}; ${process?.platform}-${process?.arch}; ${process?.release?.name}-${process?.version})`
  #EWA_URL
  #failedScanID // ensure there that scan failure is reported only once
  #tokenContextByScanID
  #retryDelays

  constructor({ retryDelays = RETRY_DELAYS } = {}) {
    this.#retryDelays = retryDelays
    this.enabled = !!this.#EUREKA_AGENT_TOKEN
    this.#EWA_URL = this.#claims(this.#EUREKA_AGENT_TOKEN).aud?.replace(/\/$/, '')
    this.#failedScanID = undefined
    this.#tokenContextByScanID = new Map()
  }

  async send(path, params, body, token) {
    let res
    try {
      res = await this.#sendRaw(path, params, body, token)
    } catch (error) {
      this.#clearTokenContext(path, params)
      await this.#reportScanFailure(path, params)
      throw error
    }
    this.#clearTokenContext(path, params)
    if (!res.ok) await this.#reportScanFailure(path, params)
    return res
  }

  async sendSensitive(path, params, body) {
    this.#cacheTokenContext(path, params, body)
    if (path === `scans/:scanID/results`) return this.#sendWithRetries(path, params, body)
    try {
      return this.send(path, params, body, await this.#token(params?.scanID))
    } catch (error) {
      await this.#reportScanFailure(path, params)
      throw error
    }
  }

  async receive(path, params, token) {
    let res
    try {
      res = await this.#receiveRaw(path, params, token)
    } catch (error) {
      await this.#reportScanFailure(path, params)
      throw error
    }
    if (!res.ok) await this.#reportScanFailure(path, params)
    try {
      return await res.json()
    } catch (error) {
      await this.#reportScanFailure(path, params)
    }
  }

  async receiveSensitive(path, params) {
    try {
      return this.receive(path, params, await this.#token(params?.scanID))
    } catch (error) {
      await this.#reportScanFailure(path, params)
      throw error
    }
  }

  //
  // private
  //

  // Uploads again after temporary problems. The server recognizes results that it already has.
  async #sendWithRetries(path, params, body) {
    for (let attempt = 0; ; attempt++) {
      const isLastAttempt = attempt >= this.#retryDelays.length
      let res, failure
      try {
        // Every token can only be used once.
        res = await this.#sendRaw(path, params, body, await this.#token(params?.scanID))
      } catch (error) {
        failure = error
      }

      const isTemporary = failure ? this.#isTemporaryError(failure) : isTemporaryStatus(res.status)
      if (isLastAttempt || !isTemporary) {
        if (failure || !res.ok) await this.#reportScanFailure(path, params)
        if (failure) throw failure
        return res
      }

      // Free the connection.
      await res?.body?.cancel().catch(() => {})
      await new Promise(resolve => setTimeout(resolve, this.#retryDelays[attempt]))
    }
  }

  #isTemporaryError(error) {
    // The token was refused, or could not be requested.
    if (error.status) return isTemporaryStatus(error.status)
    const cause = error instanceof TypeError ? error : error.cause
    // This is how fetch() reports network errors. Other type errors are mistakes in the code.
    return cause instanceof TypeError && ['fetch failed', 'terminated'].includes(cause.message)
  }

  #claims(jwt) {
    let claims = undefined
    try { claims = jwtDecode(jwt) } catch (error) {}
    return claims ?? {}
  }

  async #token(scanID) {
    const tokenContext = this.#tokenContextByScanID.get(scanID)

    try {
      const response = await fetch(`${this.#EWA_URL}/vdbe/token`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.#EUREKA_AGENT_TOKEN}`,
          'Content-Type': 'application/json',
          'User-Agent': this.#USER_AGENT,
          'Accept': 'application/json'
        },
        body: JSON.stringify(tokenContext ?? {})
      })
      if (!response.ok) {
        const error = new Error(`Telemetry token request failed at /vdbe/token [${response.status}] ${response.statusText}: ${await response.text()}`)
        error.status = response.status
        throw error
      }
      const data = await response.json()
      return data.token
    } catch (error) {
      const repository = tokenContext?.repository?.fullName
      const message = repository
        ? `Sensitive telemetry was skipped because the configured EUREKA_AGENT_TOKEN is not authorized for repository '${repository}'.`
        : 'Sensitive telemetry was skipped because the configured EUREKA_AGENT_TOKEN could not be authorized for the current scanned repository.'
      const failure = new Error(message, { cause: error })
      failure.status = error.status
      throw failure
    }
  }

  async #sendRaw(path, params, body, token) {
    return fetch(this.#toPostURL(path, params, token), {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token ?? this.#EUREKA_AGENT_TOKEN}`,
        'Content-Type': this.#toContentType(path),
        'User-Agent': this.#USER_AGENT,
        'Accept': 'application/json'
      },
      body: this.#toBody(path, body),
      ...(path === 'scans/:scanID/results' ? { dispatcher: resultsDispatcher } : {})
    })
    .then(async (res) => {
//TODO: Display this on stdout only if --debug option is selected on the cmd line.
//if (!res.ok) console.log(`POST ${this.#toPostURL(path, params, token)} [${res.status}] ${res.statusText}: ${await res.text()}`)
      return res
    })
  }

  async #receiveRaw(path, params, token) {
    return fetch(this.#toReceiveURL(path, params, token), {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token ?? this.#EUREKA_AGENT_TOKEN}`,
        'User-Agent': this.#USER_AGENT,
        'Accept': 'application/json'
      }
    }).then(async (res) => {
//TODO: Display this on stdout only if --debug option is selected on the cmd line.
//if (!res.ok) console.log(`GET ${this.#toReceiveURL(path, params, token)} [${res.status}] ${res.statusText}`)
      return res
    })
  }

  async #reportScanFailure(path, params) {
    if (!this.enabled) return
    const scanID = params?.scanID
    if (!scanID || path === `scans/:scanID/failed`) return
    // if scan failure already reported, skip
    if (this.#failedScanID === scanID) return
    
    // mark scan failure as reported
    this.#failedScanID = scanID

    try {
      // we could choose to pass the error and send it somewhere possibly
      await this.#sendRaw(`scans/:scanID/failed`, { scanID }, {})
    } catch (error) {
    }
  }

  #cacheTokenContext(path, params, body) {
    if (path !== `scans/:scanID/started`) return

    const scanID = params?.scanID
    const repository = this.#toRepositoryTokenPayload(body?.metadata)
    if (!scanID || !repository) return

    this.#tokenContextByScanID.set(scanID, { repository })
  }

  #clearTokenContext(path, params) {
    if (![`scans/:scanID/completed`, `scans/:scanID/failed`].includes(path)) return

    const scanID = params?.scanID
    if (scanID) this.#tokenContextByScanID.delete(scanID)
  }

  #toRepositoryTokenPayload(metadata) {
    if (metadata?.type !== 'git') return undefined

    const owner = [metadata.repo?.owner, metadata.repo?.path].filter(Boolean).join('/')
    const name = metadata.repo?.name
    const provider = metadata.repo?.source?.type
    if (!owner || !name || !provider) return undefined

    return {
      provider,
      fullName: `${owner}/${name}`,
      owner,
      name
    }
  }

  #toPostURL(path, params, token) {
    const claims = this.#claims(token ?? this.#EUREKA_AGENT_TOKEN)
    const aud = claims.aud.replace(/\/$/, '')
    if (path === `scans/started`) return `${aud}/scans/started`
    if (path === `scans/:scanID/started`) return `${aud}/scans/${params.scanID}/started`
    if (path === `scans/:scanID/completed`) return `${aud}/scans/${params.scanID}/completed`
    if (path === `scans/:scanID/failed`) return `${aud}/scans/${params.scanID}/failed`
    if (path === `scans/:scanID/results`) return `${aud}/scans/${params.scanID}/results`
    throw new Error(`Internal Error: Unknown telemetry event: POST ${path}`)
  }

  #toReceiveURL(path, params, token) {
    const claims = this.#claims(token ?? this.#EUREKA_AGENT_TOKEN)
    const aud = claims.aud.replace(/\/$/, '')
    if (path === `scans/:scanID/summary`) return `${aud}/scans/${params.scanID}/summary`
    throw new Error(`Internal Error: Unknown telemetry event: GET ${path}`)
  }

  #toContentType(path) {
    if (path === `scans/:scanID/log`) return 'text/plain'
    return 'application/json'
  }

  #toBody(path, body) {
    if (path === `scans/started`) body = { ...body }
    if (path === `scans/:scanID/started`) body = { ...body }
    if (path === `scans/:scanID/completed`) body = { ...this.#toFindings(body.summary), timestamp: DateTime.now().toISO(), status: 'success', log: { sizeBytes: 0, warnings: 0, errors: 0, link: 'none' }, params: { id: '' }, scanExitCode: body.scanExitCode }
    if (path === `scans/:scanID/failed`) body = { ...body, timestamp: DateTime.now().toISO(), status: 'failure', findings: { total: 0, critical: 0, high: 0, med: 0, low: 0 }, log: { sizeBytes: 0, warnings: 0, errors: 0, link: 'none' }, params: { id: '' }}
    if (path === `scans/:scanID/results`) body = { findings: body.findings /* SARIF */, log: Buffer.from(body.log, 'utf8').toString('base64'), sboms: body.sboms, isLatestCommit: body.isLatestCommit }
    return JSON.stringify(body)
  }

  #toFindings(summary) {
    return {
      findings: {
        total: summary.errors.length + summary.warnings.length + summary.notes.length,
        critical: 0,
        high: summary.errors.length,
        med: summary.warnings.length,
        low: summary.notes.length
      }
    }
  }
}

module.exports = {
  Telemetry
}
