const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { beforeEach, afterEach, test } = require('node:test')
const git = require('../src/util/git')
const parseDiff = require('../src/util/git/diff')
const filterByDiff = require('../src/util/sarif/transforms/filter_by_diff')

const originalEnv = process.env
let folder

const run = (...args) => execFileSync('git', args, { cwd: folder, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
const write = (file, lines) => fs.writeFileSync(path.join(folder, file), lines.join('\n') + '\n')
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

const isDirty = (outfile, target = folder) => git.hasUncommittedChanges(target, git.metadata(folder), outfile)

test('changed, staged, deleted and new files are uncommitted changes', () => {
  write('a.js', ['1'])
  write('.gitignore', ['ignored.js'])
  commit()
  write('ignored.js', ['1'])
  assert.equal(isDirty(), false)

  write('a.js', ['2'])
  assert.equal(isDirty(), true)
  run('add', 'a.js')
  assert.equal(isDirty(), true)
  commit()
  assert.equal(isDirty(), false)

  write('new.js', ['1'])
  assert.equal(isDirty(), true)
  commit()
  fs.rmSync(path.join(folder, 'a.js'))
  assert.equal(isDirty(), true)
})

test('only changes in the scanned folder count, without the output file', () => {
  for (const name of ['src', 'lib', 'out']) fs.mkdirSync(path.join(folder, name))
  write('src/a.js', ['1'])
  write('lib/a.js', ['1'])
  commit()
  write('lib/a.js', ['2'])
  assert.equal(isDirty(undefined, path.join(folder, 'src')), false)
  assert.equal(isDirty(), true)
  commit()

  const outfile = path.join(folder, 'out', 'scan[1].sarif')
  assert.equal(isDirty(outfile), false)
  write('out/scan[1].sarif', ['{}'])
  assert.equal(isDirty(outfile), false)
  assert.equal(isDirty(outfile, path.join(folder, 'src')), false)
  assert.equal(isDirty(), true)
  write('out/scan1.sarif', ['{}'])
  assert.equal(isDirty(outfile), true)
})

test('there are no uncommitted changes in CI, and none are known without Git', () => {
  commit()
  write('new.js', ['1'])
  for (const env of [{ CI: 'true' }, { TF_BUILD: 'True' }, { JENKINS_URL: 'https://jenkins.example.com' }]) {
    process.env = { PATH: originalEnv.PATH, HOME: originalEnv.HOME, ...env }
    assert.equal(isDirty(), false)
  }
  process.env = { PATH: originalEnv.PATH, HOME: originalEnv.HOME, CI: 'false' }
  assert.equal(isDirty(), true)

  assert.equal(git.hasUncommittedChanges(folder, { type: 'folder' }), undefined)
  assert.equal(git.hasUncommittedChanges(path.join(folder, 'missing'), { type: 'git' }), undefined)
})

test('diff has added and removed lines, whatever the configuration of Git', () => {
  write('edited.js', ['1', '2', '3', '4', '5'])
  write('with space.js', ['1'])
  write('é.js', ['1'])
  write('deleted.js', ['1', '2'])
  write('tricky.sql', ['1', '-- a/tricky.sql', '3'])
  commit()
  run('checkout', '--quiet', '-b', 'feature/a')
  write('edited.js', ['1', 'two', '3', '5', '6', '7'])
  write('with space.js', ['1', '2'])
  write('é.js', ['one'])
  write('tricky.sql', ['1', '++ b/other.js', '3', '4'])
  fs.rmSync(path.join(folder, 'deleted.js'))
  commit()
  run('config', 'diff.noprefix', 'true')
  run('config', 'color.ui', 'always')

  assert.deepEqual(Object.fromEntries(parseDiff(run(...parseDiff.GIT_ARGS, 'main...HEAD'))), {
    'edited.js': { added: [[2, 2], [5, 6]], removed: [[2, 2], [4, 4]] },
    'with space.js': { added: [[2, 2]], removed: [] },
    'é.js': { added: [[1, 1]], removed: [[1, 1]] },
    'deleted.js': { added: [], removed: [[1, 2]] },
    'tricky.sql': { added: [[2, 2], [4, 4]], removed: [[2, 2]] }
  })
})

test('filtering by diff reports a partial scope and what was left out', () => {
  const result = (ruleId, uri, startLine) => ({
    ruleId,
    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }]
  })
  const diff = new Map([['a.js', { added: [[2, 3]], removed: [[9, 9]] }]])
  const sarif = filterByDiff({
    runs: [
      {
        properties: { includedirs: ['src'] },
        results: [result('R1', 'a.js', 2), result('R1', 'a.js', 9), result('R1', 'a.js', 10), result('R2', 'b.js', 2), { ruleId: 'R3' }]
      },
      { results: [] }
    ]
  }, diff)
  const files = [{ path: 'a.js', added: [[2, 3]], removed: [[9, 9]] }]

  assert.deepEqual(sarif.runs[0].results, [result('R1', 'a.js', 2)])
  assert.deepEqual(sarif.runs[0].properties, {
    includedirs: ['src'],
    analysisscope: 'diff',
    diff: { files, omitted: [{ ruleId: 'R1', uri: 'a.js' }, { ruleId: 'R2', uri: 'b.js' }, { ruleId: 'R3', uri: undefined }] }
  })
  assert.deepEqual(sarif.runs[1].properties, { analysisscope: 'diff', diff: { files, omitted: [] } })
})
