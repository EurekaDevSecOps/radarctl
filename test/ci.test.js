const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { getCiBranch, getCiHeadCommit } = require('../src/util/ci')

const HEAD = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const MERGED = 'c'.repeat(40)

const withGithubEvent = (event, env) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'radar-test-')), 'event.json')
  fs.writeFileSync(file, JSON.stringify(event))
  return { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/app', GITHUB_EVENT_PATH: file, ...env }
}
const pullRequest = (sha, repository = 'acme/app') => ({
  pull_request: { head: { ref: 'feature/a', sha, repo: { full_name: repository } } }
})
const gitlab = { GITLAB_CI: 'true', CI_COMMIT_SHA: HEAD }
const gitlabMergeRequest = {
  ...gitlab,
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'feature/a',
  CI_MERGE_REQUEST_PROJECT_ID: '1',
  CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '1'
}
const bitbucket = { BITBUCKET_BUILD_NUMBER: '1', BITBUCKET_BRANCH: 'feature/a' }
const azure = { TF_BUILD: 'True', BUILD_SOURCEVERSION: HEAD }
const jenkins = { JENKINS_URL: 'https://jenkins.example.com', GIT_COMMIT: HEAD }

const cases = [
  ['no CI', {}, null],
  ['GitHub push', withGithubEvent({}, { GITHUB_REF: 'refs/heads/feature/a', GITHUB_SHA: HEAD }), 'feature/a'],
  ['GitHub tag', withGithubEvent({}, { GITHUB_REF: 'refs/tags/v1', GITHUB_SHA: HEAD }), null],
  ['GitHub pull request, merge commit', withGithubEvent(pullRequest(OTHER), { GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: HEAD }), 'feature/a'],
  ['GitHub pull request, head commit', withGithubEvent(pullRequest(HEAD), { GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: OTHER }), 'feature/a'],
  ['GitHub pull request from a fork', withGithubEvent(pullRequest(OTHER, 'someone/app'), { GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: HEAD }), null],
  ['GitHub pull request from a deleted fork', withGithubEvent({ pull_request: { head: { ref: 'main', sha: HEAD, repo: null } } }, {}), null],
  ['GitHub pull_request_target', withGithubEvent(pullRequest(OTHER), { GITHUB_REF: 'refs/heads/main', GITHUB_SHA: HEAD }), 'main'],
  ['GitHub without the event file', { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: HEAD, GITHUB_HEAD_REF: 'main' }, null],
  ['GitHub, other commit checked out', withGithubEvent({}, { GITHUB_REF: 'refs/heads/main', GITHUB_SHA: OTHER }), null],
  ['GitLab branch', { ...gitlab, CI_COMMIT_BRANCH: 'feature/a' }, 'feature/a'],
  ['GitLab tag', { ...gitlab, CI_COMMIT_TAG: 'v1', CI_COMMIT_REF_NAME: 'v1' }, null],
  ['GitLab merge request', gitlabMergeRequest, 'feature/a'],
  ['GitLab merge request from a fork', { ...gitlabMergeRequest, CI_MERGE_REQUEST_SOURCE_PROJECT_ID: '2' }, null],
  ['GitLab, other commit checked out', { ...gitlab, CI_COMMIT_SHA: OTHER, CI_COMMIT_BRANCH: 'main' }, null],
  ['Bitbucket branch, short commit', { ...bitbucket, BITBUCKET_COMMIT: HEAD.slice(0, 12) }, 'feature/a'],
  ['Bitbucket tag', { BITBUCKET_BUILD_NUMBER: '1', BITBUCKET_TAG: 'v1', BITBUCKET_COMMIT: HEAD }, null],
  ['Bitbucket pull request, merged locally', { ...bitbucket, BITBUCKET_COMMIT: MERGED }, 'feature/a', [MERGED, OTHER]],
  ['Bitbucket, commit added by the job', { ...bitbucket, BITBUCKET_COMMIT: MERGED }, null, [MERGED]],
  ['Azure branch', { ...azure, BUILD_SOURCEBRANCH: 'refs/heads/feature/a' }, 'feature/a'],
  ['Azure tag', { ...azure, BUILD_SOURCEBRANCH: 'refs/tags/v1' }, null],
  ['Azure pull request', { ...azure, BUILD_SOURCEBRANCH: 'refs/pull/1/merge', SYSTEM_PULLREQUEST_SOURCEBRANCH: 'refs/heads/feature/a', SYSTEM_PULLREQUEST_ISFORK: 'False' }, 'feature/a'],
  ['Azure pull request from a fork', { ...azure, SYSTEM_PULLREQUEST_SOURCEBRANCH: 'main', SYSTEM_PULLREQUEST_ISFORK: 'True' }, null],
  ['Jenkins multibranch', { ...jenkins, BRANCH_NAME: 'feature/a' }, 'feature/a'],
  ['Jenkins pull request', { ...jenkins, CHANGE_ID: '1', BRANCH_NAME: 'PR-1', CHANGE_BRANCH: 'feature/a' }, 'feature/a'],
  ['Jenkins pull request from a fork', { ...jenkins, CHANGE_ID: '1', CHANGE_BRANCH: 'main', CHANGE_FORK: 'someone' }, null],
  ['Jenkins tag', { ...jenkins, TAG_NAME: 'v1', BRANCH_NAME: 'v1' }, null],
  ['Jenkins single job', { ...jenkins, GIT_BRANCH: 'origin/feature/a' }, 'feature/a'],
  ['Jenkins commit build', { ...jenkins, GIT_BRANCH: 'detached' }, null]
]

for (const [name, env, expected, parents] of cases) {
  test(`branch in CI: ${name}`, () => {
    assert.equal(getCiBranch({ commit: HEAD, parents, env }), expected)
  })
}

const headCases = [
  ['a commit without a merge', withGithubEvent(pullRequest(OTHER), { GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: HEAD }), HEAD, [MERGED]],
  ['no CI', {}, HEAD],
  ['GitHub pull request', withGithubEvent(pullRequest(OTHER), { GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: HEAD }), OTHER],
  ['GitHub pull request, other merge checked out', withGithubEvent(pullRequest(OTHER), { GITHUB_REF: 'refs/pull/1/merge', GITHUB_SHA: 'd'.repeat(40) }), HEAD],
  ['GitHub push of a merge', withGithubEvent({}, { GITHUB_REF: 'refs/heads/main', GITHUB_SHA: HEAD }), HEAD],
  ['GitLab merged result', { ...gitlabMergeRequest, CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: OTHER }, OTHER],
  ['GitLab merge request', gitlabMergeRequest, HEAD],
  ['Bitbucket pull request, short commit', { ...bitbucket, BITBUCKET_COMMIT: OTHER.slice(0, 12) }, OTHER],
  ['Bitbucket push of a merge', { ...bitbucket, BITBUCKET_COMMIT: HEAD }, HEAD],
  ['Azure pull request', { ...azure, SYSTEM_PULLREQUEST_SOURCEBRANCH: 'refs/heads/feature/a', SYSTEM_PULLREQUEST_SOURCECOMMITID: OTHER }, OTHER],
  ['Jenkins pull request, merged locally', { ...jenkins, GIT_COMMIT: OTHER, CHANGE_ID: '1', CHANGE_BRANCH: 'feature/a' }, OTHER]
]

for (const [name, env, expected, parents = [MERGED, OTHER]] of headCases) {
  test(`last commit of the branch in CI: ${name}`, () => {
    assert.equal(getCiHeadCommit({ commit: HEAD, parents, env }), expected)
  })
}
