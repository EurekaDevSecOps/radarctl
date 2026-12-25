const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { after, before, beforeEach, afterEach, test } = require('node:test')
const git = require('../src/util/git')
const { history, isLatestCommit } = require('../src/util/git/history')

const originalEnv = process.env
let root
let server
let commits

const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()

// Creates many commits at once.
const importCommits = (folder, ref, count, from) => {
  const stream = Array.from({ length: count }, (_, index) => [
    `commit ${ref}`,
    `committer Test <test@example.com> ${1700000000 + index} +0000`,
    'data 6',
    'change',
    ...(index === 0 && from ? [`from ${from}`] : []),
    'M 100644 inline file.txt',
    `data ${String(index).length}`,
    String(index),
    ''
  ].join('\n')).join('\n')
  execFileSync('git', ['fast-import', '--quiet', '--force'], { cwd: folder, input: stream })
}

const clone = (...args) => {
  const folder = fs.mkdtempSync(path.join(root, 'clone-'))
  run(root, 'clone', '--quiet', ...args, `file://${server}`, folder)
  return folder
}
const temporaryFolders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('radar-history-'))

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-test-'))
  server = path.join(root, 'acme', 'app.git')
  fs.mkdirSync(server, { recursive: true })
  run(server, 'init', '--quiet', '--bare', '--initial-branch=main')
  run(server, 'config', 'uploadpack.allowFilter', 'true')
  importCommits(server, 'refs/heads/main', 60)
  commits = run(server, 'rev-list', 'main').split('\n')
})

beforeEach(() => {
  process.env = { PATH: originalEnv.PATH, HOME: originalEnv.HOME, TMPDIR: originalEnv.TMPDIR }
})
afterEach(() => {
  process.env = originalEnv
  assert.deepEqual(temporaryFolders(), [])
})
after(() => fs.rmSync(root, { recursive: true, force: true }))

test('history of a full clone needs no download', () => {
  const folder = clone()
  run(folder, 'remote', 'set-url', 'origin', 'file:///does/not/exist')

  assert.deepEqual(history(folder, { commit: commits[0], branch: 'main' }), {
    commits, parents: [commits[1]], complete: true
  })
})

test('history of a clone with enough levels needs no download', () => {
  const folder = clone('--depth=55')
  run(folder, 'remote', 'set-url', 'origin', 'file:///does/not/exist')

  assert.deepEqual(history(folder, { commit: commits[0], branch: 'main' }), {
    commits: commits.slice(0, 55), parents: [commits[1]], complete: false
  })
})

test('history of a shallow clone is downloaded without changing the clone', () => {
  const folder = clone('--depth=1')
  const shallow = fs.readFileSync(path.join(folder, '.git', 'shallow'), 'utf8')
  const objects = run(folder, 'count-objects', '-v')

  assert.deepEqual(history(folder, { commit: commits[0], branch: 'main' }), {
    commits: commits.slice(0, 50), parents: [commits[1]], complete: false
  })
  assert.equal(fs.readFileSync(path.join(folder, '.git', 'shallow'), 'utf8'), shallow)
  assert.equal(run(folder, 'count-objects', '-v'), objects)
  assert.equal(run(folder, 'status', '--porcelain'), '')
})

test('history is what the clone has if the download fails', () => {
  const folder = clone('--depth=2')
  run(folder, 'remote', 'set-url', 'origin', 'file:///does/not/exist')

  assert.deepEqual(history(folder, { commit: commits[0], branch: 'main' }), {
    commits: commits.slice(0, 2), parents: [commits[1]], complete: false
  })
})

test('history has the parents if only one commit is there', () => {
  const folder = clone('--depth=1')
  run(folder, 'remote', 'set-url', 'origin', 'file:///does/not/exist')

  assert.deepEqual(history(folder, { commit: commits[0], branch: 'main' }), {
    commits: [commits[0]], parents: [commits[1]], complete: false
  })
})

test('history is null for an unknown commit', () => {
  assert.equal(history(clone('--depth=1'), { commit: 'a'.repeat(40), branch: 'main' }), null)
})

test('history starts with the main line and is limited', () => {
  const folder = path.join(root, 'large')
  fs.mkdirSync(folder)
  run(folder, 'init', '--quiet', '--initial-branch=main')
  importCommits(folder, 'refs/heads/main', 600)
  importCommits(folder, 'refs/heads/feature', 600, 'refs/heads/main~599')
  const merge = execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', 'main^{tree}', '-p', 'main', '-p', 'feature', '-m', 'merge'], { cwd: folder }).toString().trim()

  const known = history(folder, { commit: merge, branch: 'main' })
  assert.deepEqual(known.commits.slice(0, 601), [merge, ...run(folder, 'rev-list', 'main').split('\n')])
  assert.equal(known.commits.length, 1000)
  assert.equal(known.parents.length, 2)
  assert.equal(known.complete, false)
})

test('history gives up on a server that does not answer, and sends it the credentials of the clone', async (t) => {
  // The request is made by a child process, so this process can't answer it while it waits.
  const folder = clone('--depth=1')
  const requests = path.join(root, 'requests.txt')
  const script = `
    const server = require('node:http').createServer((request) => {
      require('node:fs').appendFileSync(${JSON.stringify(requests)}, (request.headers.authorization ?? 'none') + '\\n')
    })
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))`
  const child = require('node:child_process').spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const port = await new Promise((resolve) => child.stdout.once('data', (data) => resolve(String(data).trim())))
  const url = `http://127.0.0.1:${port}/`
  run(folder, 'remote', 'set-url', 'origin', `${url}acme/app.git`)
  // Newer versions of actions/checkout keep the credentials in a file that the clone includes.
  const credentials = path.join(root, 'credentials.config')
  run(folder, 'config', '--file', credentials, `http.${url}.extraheader`, 'AUTHORIZATION: basic secret')
  run(folder, 'config', `includeIf.gitdir:${fs.realpathSync(folder)}/.git.path`, credentials)

  const started = Date.now()
  const known = history(folder, { commit: commits[0], branch: 'main', timeout: 1500 })
  assert.deepEqual(known.commits, [commits[0]])
  assert.ok(Date.now() - started < 5000)
  assert.equal(fs.readFileSync(requests, 'utf8').split('\n')[0], 'basic secret')
})

test('latest commit of the branch', () => {
  const folder = clone()
  run(server, 'update-ref', 'refs/heads/other/main', commits[5])

  assert.equal(isLatestCommit(folder, { commit: commits[0], branch: 'main' }), true)
  assert.equal(isLatestCommit(folder, { commit: commits[1], branch: 'main' }), false)
  assert.equal(isLatestCommit(folder, { commit: commits[0], branch: 'deleted' }), null)
  assert.equal(isLatestCommit(folder, { commit: commits[0], branch: '' }), null)
  run(folder, 'remote', 'set-url', 'origin', 'file:///does/not/exist')
  assert.equal(isLatestCommit(folder, { commit: commits[0], branch: 'main' }), null)
})

test('pull requests that CI merged are ordered by the last commit of their branch', () => {
  // Given a pull request, and a job that only has its merge commit
  importCommits(server, 'refs/heads/feature/a', 3, 'refs/heads/main')
  const head = run(server, 'rev-parse', 'feature/a')
  const merge = execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', 'main^{tree}', '-p', 'main', '-p', 'feature/a', '-m', 'merge'], { cwd: server }).toString().trim()
  run(server, 'update-ref', 'refs/pull/1/merge', merge)
  const folder = fs.mkdtempSync(path.join(root, 'job-'))
  run(folder, 'init', '--quiet')
  run(folder, 'remote', 'add', 'origin', `file://${server}`)
  run(folder, 'fetch', '--quiet', '--depth=1', 'origin', 'refs/pull/1/merge')
  run(folder, 'checkout', '--quiet', 'FETCH_HEAD')
  const event = path.join(root, 'event.json')
  fs.writeFileSync(event, JSON.stringify({ pull_request: { head: { ref: 'feature/a', sha: head, repo: { full_name: 'acme/app' } } } }))
  Object.assign(process.env, { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/app', GITHUB_EVENT_PATH: event, GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: merge })
  const metadata = { type: 'git', commit: { id: merge, branch: 'feature/a' } }

  const known = git.revisionHistory(folder, metadata)
  assert.equal(known.head, head)
  assert.equal(known.commits[0], head)
  assert.equal(known.commits[3], commits[0])
  assert.equal(git.isLatestRevision(folder, metadata), true)

  // And when the branch is rebased
  run(server, 'update-ref', 'refs/heads/feature/a', commits[0])
  assert.equal(git.isLatestRevision(folder, metadata), false)
})

test('scans of folders have no history', () => {
  assert.equal(git.revisionHistory(root, { type: 'folder' }), undefined)
  assert.equal(git.isLatestRevision(root, { type: 'folder' }), null)
})
