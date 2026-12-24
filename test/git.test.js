const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { beforeEach, afterEach, test } = require('node:test')
const git = require('../src/util/git')

const originalEnv = process.env
let folder

const run = (...args) => execFileSync('git', args, { cwd: folder, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
const commit = () => {
  run('add', '-A')
  run('commit', '--quiet', '--allow-empty', '-m', 'change')
  return run('rev-parse', 'HEAD')
}

beforeEach(() => {
  // Keep the CI that runs these tests from being detected.
  process.env = { PATH: originalEnv.PATH, HOME: originalEnv.HOME }
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-test-'))
  run('init', '--quiet', '--initial-branch=main')
  run('config', 'user.name', 'Test')
  run('config', 'user.email', 'test@example.com')
  run('config', 'commit.gpgsign', 'false')
  run('remote', 'add', 'origin', 'https://github.com/acme/app.git')
  // Don't look up the default branch over the network.
  run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
})

afterEach(() => {
  process.env = originalEnv
  fs.rmSync(folder, { recursive: true, force: true })
})

test('metadata has the checked-out branch and commit', () => {
  const id = commit()
  run('checkout', '--quiet', '-b', 'feature/a')
  run('tag', 'feature/a')

  const metadata = git.metadata(folder)
  assert.equal(metadata.commit?.branch, 'feature/a')
  assert.equal(metadata.commit.id, id)
})

test('metadata never has HEAD as the branch', () => {
  commit()
  run('checkout', '--quiet', '--detach')

  assert.equal(git.metadata(folder).commit?.branch, '')
})

test('metadata has the branch of the CI job for a detached commit', () => {
  const id = commit()
  run('checkout', '--quiet', '--detach')
  Object.assign(process.env, { GITLAB_CI: 'true', CI_COMMIT_SHA: id, CI_COMMIT_BRANCH: 'feature/a' })

  const metadata = git.metadata(folder)
  assert.equal(metadata.commit?.branch, 'feature/a')
  assert.equal(metadata.commit.id, id)
})

test('metadata has the branch of a pull request that was merged locally', () => {
  commit()
  run('checkout', '--quiet', '-b', 'feature/a')
  const id = commit()
  run('checkout', '--quiet', '--detach', 'main')
  run('merge', '--quiet', '--no-ff', '-m', 'merge', 'feature/a')
  Object.assign(process.env, { BITBUCKET_BUILD_NUMBER: '1', BITBUCKET_COMMIT: id, BITBUCKET_BRANCH: 'feature/a' })

  const metadata = git.metadata(folder)
  assert.equal(metadata.commit?.branch, 'feature/a')
  assert.notEqual(metadata.commit.id, id)
})
