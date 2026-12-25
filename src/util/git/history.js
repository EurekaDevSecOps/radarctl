const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const MAX_COMMITS = 1000
const MIN_LEVELS = 50
const FETCH_TIMEOUT = 30 * 1000
const LS_REMOTE_TIMEOUT = 10 * 1000

// Settings that Git needs to reach the remote. CI systems store credentials in the checkout.
const REMOTE_SETTINGS = /^(http|https|credential|url|ssh)\.|^core\.(sshcommand|gitproxy|askpass)$/i

const git = (folder, args, options = {}) =>
  execFileSync('git', args, { cwd: folder, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, ...options })
    .toString().trim()

const lines = (output) => output.split('\n').filter((line) => line)

// Reads the parents from the commit itself, because Git hides them in shallow clones.
function commitParents (folder, commit = 'HEAD') {
  return git(folder, ['cat-file', '-p', commit]).split('\n\n')[0].split('\n')
    .filter((line) => line.startsWith('parent '))
    .map((line) => line.slice('parent '.length))
}

// Never downloads missing commits, and never waits for a password.
const offline = () => ({ ...process.env, GIT_NO_LAZY_FETCH: '1' })
function remoteEnv (folder) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  let sshCommand = env.GIT_SSH_COMMAND || env.GIT_SSH
  try {
    sshCommand ||= git(folder, ['config', '--get', 'core.sshCommand'])
  } catch (error) {
    // It's not set.
  }
  if (!sshCommand) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
  return env
}

// Passes the settings of the checkout to another repository. They can contain credentials, so they
// go through the environment and not the command line, where other processes could read them.
function withRemoteSettings (folder, env) {
  const output = git(folder, ['config', '--local', '--includes', '--null', '--list'])
  let count = Number(env.GIT_CONFIG_COUNT) || 0
  for (const entry of output.split('\0')) {
    const separator = entry.indexOf('\n')
    const key = separator < 0 ? entry : entry.slice(0, separator)
    if (!REMOTE_SETTINGS.test(key)) continue
    env[`GIT_CONFIG_KEY_${count}`] = key
    env[`GIT_CONFIG_VALUE_${count}`] = separator < 0 ? 'true' : entry.slice(separator + 1)
    count += 1
  }
  env.GIT_CONFIG_COUNT = String(count)
  return env
}

const isShallow = (folder) => git(folder, ['rev-parse', '--is-shallow-repository']) === 'true'

function hasEnoughHistory (folder, commit) {
  try {
    if (!isShallow(folder)) {
      git(folder, ['cat-file', '-e', `${commit}^{commit}`], { env: offline() })
      return true
    }
    const levels = git(folder, ['rev-list', '--first-parent', `--max-count=${MIN_LEVELS}`, '--count', commit], { env: offline() })
    return Number(levels) >= MIN_LEVELS
  } catch (error) {
    // The commit isn't there, such as the last commit of a pull request if only its merge is.
    return false
  }
}

function readHistory (folder, commit) {
  const options = { env: offline() }
  const mainLine = lines(git(folder, ['rev-list', '--first-parent', `--max-count=${MAX_COMMITS}`, commit], options))
  const all = lines(git(folder, ['rev-list', `--max-count=${MAX_COMMITS + 1}`, commit], options))

  return {
    commits: [...new Set([...mainLine, ...all])].slice(0, MAX_COMMITS),
    parents: commitParents(folder, commit),
    complete: all.length <= MAX_COMMITS && !isShallow(folder)
  }
}

// Downloads the commits, but no files, into a temporary repository. The checkout stays as it is.
function fetchHistory (folder, commit, branch, timeout) {
  const deadline = Date.now() + timeout
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-history-'))
  try {
    const remote = git(folder, ['config', '--get', 'remote.origin.url'])
    const env = withRemoteSettings(folder, remoteEnv(folder))
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']) delete env[name]
    git(temporary, ['init', '--quiet', '--bare'], { env })

    // Some servers only offer branches, and not every commit.
    const refs = [commit, ...(branch ? [`refs/heads/${branch}`] : [])]
    for (const ref of refs) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        // The URL can be a path that is relative to the checkout, so run it there.
        git(folder, [`--git-dir=${temporary}`, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags',
          `--depth=${MIN_LEVELS}`, '--filter=tree:0', '--', remote, ref], { env, timeout: remaining, killSignal: 'SIGKILL' })
        return readHistory(temporary, commit)
      } catch (error) {
        // Try the next one.
      }
    }
    return null
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

/**
 * Returns the commits that a commit is based on, so that scans can be put in order. The main line comes
 * first. Returns null if they are unknown, because that must never keep a scan from running.
 */
function history (folder, { commit, branch, timeout = FETCH_TIMEOUT }) {
  try {
    if (hasEnoughHistory(folder, commit)) return readHistory(folder, commit)
  } catch (error) {
    return null
  }

  try {
    const fetched = fetchHistory(folder, commit, branch, timeout)
    if (fetched) return fetched
  } catch (error) {
    // Fall back to what is there.
  }

  try {
    return readHistory(folder, commit)
  } catch (error) {
    return null
  }
}

/** Tells if a commit is the latest one of its branch on the remote, or null if that is unknown. */
function isLatestCommit (folder, { commit, branch, timeout = LS_REMOTE_TIMEOUT }) {
  if (!commit || !branch) return null
  try {
    const ref = `refs/heads/${branch}`
    const output = git(folder, ['ls-remote', 'origin', ref], { env: remoteEnv(folder), timeout, killSignal: 'SIGKILL' })
    // A pattern also matches the end of longer names.
    const latest = lines(output).map((line) => line.split('\t')).find(([, name]) => name === ref)
    // Without the branch, it was probably deleted.
    return latest ? latest[0] === commit : null
  } catch (error) {
    return null
  }
}

module.exports = { commitParents, history, isLatestCommit }
