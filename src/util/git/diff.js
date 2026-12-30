const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

// Produces the output that this parser expects, no matter how the user configured Git.
const GIT_ARGS = [
  '-c', 'core.quotePath=false',
  '-c', 'diff.relative=false',
  'diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv',
  '--src-prefix=a/', '--dst-prefix=b/'
]

// Reads the path from a line such as `+++ b/path`. Git appends a tab if the path has spaces,
// and quotes it if it has special characters.
const parsePath = (line, prefix) => {
  let file = line.slice(4).replace(/\t$/, '')
  if (file.startsWith('"')) {
    if (!file.endsWith('"')) return null
    // Git quotes paths using C escapes, including octal escapes for control bytes.
    const escapes = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }
    file = file.slice(1, -1).replace(/\\([0-7]{3}|[abfnrtv"\\])/g, (_, escape) =>
      escape.length === 3 ? String.fromCharCode(parseInt(escape, 8)) : (escapes[escape] ?? escape))
  }
  return file.startsWith(prefix) ? file.slice(prefix.length) : null
}

// Returns Map<filePath, { added, removed }>, where both are [startLine, endLine][]. Added lines are
// numbered as in the new file, and removed lines as in the old one.
const parseDiff = (diffOutput) => {
  const files = new Map()
  const addRange = (file, side, start) => {
    if (file === null) return
    if (!files.has(file)) files.set(file, { added: [], removed: [] })
    const ranges = files.get(file)[side]
    const last = ranges.at(-1)
    if (last && last[1] === start - 1) last[1] = start
    else ranges.push([start, start])
  }

  let oldFile = null
  let newFile = null
  let oldLine = 0
  let newLine = 0
  // How much of the current hunk is left. Its lines can look like headers, e.g. "--- a/file".
  let oldLeft = 0
  let newLeft = 0

  for (const line of diffOutput.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('+')) {
        addRange(newFile, 'added', newLine++)
        newLeft--
      } else if (line.startsWith('-')) {
        addRange(oldFile, 'removed', oldLine++)
        oldLeft--
      } else if (!line.startsWith('\\')) {
        oldLine++
        newLine++
        oldLeft--
        newLeft--
      }
      continue
    }

    const hunk = line.match(HUNK_HEADER)
    if (hunk) {
      oldLine = Number(hunk[1])
      oldLeft = Number(hunk[2] ?? 1)
      newLine = Number(hunk[3])
      newLeft = Number(hunk[4] ?? 1)
    } else if (line.startsWith('diff --git ')) {
      oldFile = null
      newFile = null
    } else if (line.startsWith('--- ')) {
      oldFile = parsePath(line, 'a/')
    } else if (line.startsWith('+++ ')) {
      newFile = parsePath(line, 'b/')
    }
  }

  return files
}

module.exports = parseDiff
module.exports.GIT_ARGS = GIT_ARGS
