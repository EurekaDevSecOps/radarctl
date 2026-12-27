const fs = require('node:fs')

const getEnvValue = (value) => {
  if (!value || value.trim() === '') return undefined
  return value
}

const CICD_PROVIDERS = {
  BITBUCKET: {
    label: 'Bitbucket',
    env: 'BITBUCKET_CLONE_DIR',
    value: 'bitbucket'
  },
  GITHUB: {
    label: 'GitHub',
    env: 'GITHUB_WORKSPACE',
    value: 'github'
  },
  GITLAB: {
    label: 'GitLab',
    env: 'CI_PROJECT_DIR',
    value: 'gitlab'
  }
}

const getBitbucketCloneDir = () =>
  getEnvValue(process.env[CICD_PROVIDERS.BITBUCKET.env])

const getGithubCloneDir = () =>
  getEnvValue(process.env[CICD_PROVIDERS.GITHUB.env])

const getGitlabCloneDir = () =>
  getEnvValue(process.env[CICD_PROVIDERS.GITLAB.env])

const isGithubActions = () => !!process.env.GITHUB_ACTIONS

const isGitlabCi = () => !!process.env.GITLAB_CI

const isSelfManagedGitlabCi = () =>
  isGitlabCi() && process.env.CI_SERVER_HOST !== 'gitlab.com'

const isBitbucketCi = () =>
  !!(
    process.env[CICD_PROVIDERS.BITBUCKET.env] ||
    process.env.BITBUCKET_BUILD_NUMBER ||
    process.env.BITBUCKET_PIPELINE_UUID
  )

const getCiProvider = () => {
  // BitBucket CI provides BITBUCKET_CLONE_DIR, BITBUCKET_BUILD_NUMBER, or BITBUCKET_PIPELINE_UUID for the repository checkout path
  if (getBitbucketCloneDir() || isBitbucketCi()) {
    return CICD_PROVIDERS.BITBUCKET.value
  }
  // GitHub Actions provides GITHUB_WORKSPACE for the repository checkout path
  if (getGithubCloneDir() || isGithubActions()) {
    return CICD_PROVIDERS.GITHUB.value
  }
  // GitLab CI provides CI_PROJECT_DIR for the repository checkout path
  if (getGitlabCloneDir() || isGitlabCi()) {
    return CICD_PROVIDERS.GITLAB.value
  }
  return 'default'
}

// resolve clone directory based on CI/CD provider or return null if not applicable
const getCloneDir = (provider = getCiProvider()) => {
  switch (provider) {
    case CICD_PROVIDERS.BITBUCKET.value:
      return getBitbucketCloneDir()
    case CICD_PROVIDERS.GITHUB.value:
      return getGithubCloneDir()
    case CICD_PROVIDERS.GITLAB.value:
      return getGitlabCloneDir()
    case 'default':
    default:
      return null
  }
}

const stripBranchPrefix = (ref) => ref?.replace(/^refs\/heads\//, '')

const readGithubEvent = (env) => {
  try {
    return JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  } catch (error) {
    return null
  }
}

// Each entry returns the branch that the CI job runs for, and the commits that it belongs to. If that
// commit is a merge that the CI system made, "head" is the last commit of the branch itself.
// Branches of forks are left out: a fork's "main" is not the "main" of this repository.
const CI_BRANCHES = [
  {
    // https://docs.github.com/en/actions/reference/workflows-and-actions/variables
    detect: (env) => env.GITHUB_ACTIONS,
    candidates: (env) => {
      const pullRequest = readGithubEvent(env)?.pull_request
      const pullRequestBranch = {
        branch: pullRequest?.head?.ref,
        fork: pullRequest?.head?.repo?.full_name !== env.GITHUB_REPOSITORY
      }

      return [
        // The job may have checked out the last commit of the pull request...
        { ...pullRequestBranch, commit: pullRequest?.head?.sha },
        // ...or, by default, the result of merging it. For the "pull_request_target" event this is
        // the target branch instead.
        env.GITHUB_REF?.startsWith('refs/pull/')
          ? { ...pullRequestBranch, commit: env.GITHUB_SHA, head: pullRequest?.head?.sha }
          : {
              branch: env.GITHUB_REF?.startsWith('refs/heads/') ? env.GITHUB_REF : undefined,
              commit: env.GITHUB_SHA
            }
      ]
    }
  },
  {
    // https://docs.gitlab.com/ci/variables/predefined_variables/
    detect: (env) => env.GITLAB_CI,
    candidates: (env) => [
      {
        branch: env.CI_COMMIT_BRANCH || env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME,
        fork: env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID !== env.CI_MERGE_REQUEST_PROJECT_ID,
        commit: env.CI_COMMIT_SHA,
        // Only set if the merge request was merged for the job.
        head: env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA
      }
    ]
  },
  {
    // https://support.atlassian.com/bitbucket-cloud/docs/variables-and-secrets/
    detect: (env) => env.BITBUCKET_BUILD_NUMBER,
    candidates: (env) => [
      // Pull request pipelines merge the target branch into the commit first.
      { branch: env.BITBUCKET_BRANCH, commit: env.BITBUCKET_COMMIT, merged: true }
    ]
  },
  {
    // https://learn.microsoft.com/en-us/azure/devops/pipelines/build/variables
    detect: (env) => env.TF_BUILD,
    candidates: (env) => [
      env.SYSTEM_PULLREQUEST_SOURCEBRANCH
        ? {
            branch: env.SYSTEM_PULLREQUEST_SOURCEBRANCH,
            fork: env.SYSTEM_PULLREQUEST_ISFORK?.toLowerCase() === 'true',
            commit: env.BUILD_SOURCEVERSION,
            head: env.SYSTEM_PULLREQUEST_SOURCECOMMITID
          }
        : {
            branch: env.BUILD_SOURCEBRANCH?.startsWith('refs/heads/') ? env.BUILD_SOURCEBRANCH : undefined,
            commit: env.BUILD_SOURCEVERSION
          }
    ]
  },
  {
    // https://www.jenkins.io/doc/book/pipeline/multibranch/#additional-environment-variables
    detect: (env) => env.JENKINS_URL,
    candidates: (env) => {
      const commit = { commit: env.GIT_COMMIT, merged: true }
      // BRANCH_NAME is "PR-<number>" for pull requests, and the name of the tag for tags.
      if (env.CHANGE_ID) return [{ ...commit, branch: env.CHANGE_BRANCH, fork: !!env.CHANGE_FORK }]
      if (env.TAG_NAME) return []
      // GIT_BRANCH is "detached" if the job is set up to build a commit.
      const remoteBranch = env.GIT_BRANCH?.startsWith('origin/') ? env.GIT_BRANCH.slice('origin/'.length) : undefined
      return [{ ...commit, branch: env.BRANCH_NAME || remoteBranch }]
    }
  }
]

/**
 * Finds what the CI job runs for, or nothing if it's unknown. CI systems check out a commit rather than
 * a branch, so Git can't tell. The job may also have checked out something else on its own, so the CI
 * variables only count if they are about the commit that is being scanned.
 */
const findCiCandidate = ({ commit, parents = [], env = process.env }) => {
  const ci = CI_BRANCHES.find(({ detect }) => detect(env))
  if (!ci) return undefined

  return ci.candidates(env).find(({ commit: ciCommit, merged }) =>
    // Some systems shorten the commit ID.
    ciCommit?.length >= 7 && [commit, ...(merged && parents.length > 1 ? parents : [])]
      .some((id) => id.startsWith(ciCommit))
  )
}

/** Whether this runs in a CI job. Most systems set "CI", also ones that are not listed above. */
const isCi = (env = process.env) =>
  (!!env.CI && env.CI.toLowerCase() !== 'false') || CI_BRANCHES.some(({ detect }) => detect(env))

/** Returns the branch that the CI job runs for, or null if it's unknown. */
const getCiBranch = (options) => {
  const candidate = findCiCandidate(options)
  if (!candidate || candidate.fork) return null

  return stripBranchPrefix(candidate.branch) || null
}

/**
 * Returns the last commit of the branch that is being scanned. That is the scanned commit, unless the CI
 * system merged the branch into its target first. Two such merges are never based on each other, so they
 * don't tell which scan is newer.
 */
const getCiHeadCommit = ({ commit, parents = [], env = process.env }) => {
  if (parents.length < 2) return commit

  const candidate = findCiCandidate({ commit, parents, env })
  const head = candidate?.head || (candidate?.merged && candidate.commit)
  return (head?.length >= 7 && parents.find((id) => id.startsWith(head))) || commit
}

module.exports = {
  CICD_PROVIDERS,
  getBitbucketCloneDir,
  getGithubCloneDir,
  getGitlabCloneDir,
  isBitbucketCi,
  isCi,
  isGithubActions,
  isGitlabCi,
  isSelfManagedGitlabCi,
  getCiBranch,
  getCiHeadCommit,
  getCiProvider,
  getCloneDir
}
