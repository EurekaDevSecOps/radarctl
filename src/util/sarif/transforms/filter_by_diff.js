const isOnAddedLine = (location, diff) => {
  const uri = location.physicalLocation?.artifactLocation?.uri
  const line = location.physicalLocation?.region?.startLine
  if (!uri || !line) return false
  return diff.get(uri)?.added.some(([start, end]) => line >= start && line <= end) ?? false
}

// Keeps only the findings on lines that the diff added. The scanners did analyze everything, so
// each run also records what the diff covers and which findings were left out. With that, Eureka can
// tell a fixed vulnerability on the changed lines from one that is merely not part of the diff.
module.exports = (sarif, diff) => {
  const files = [...diff].map(([path, { added, removed }]) => ({ path, added, removed }))

  for (const run of sarif.runs) {
    const omitted = new Map()

    run.results = run.results?.filter(result => {
      if (result.locations?.length && result.locations.every(location => isOnAddedLine(location, diff))) return true

      const finding = {
        ruleId: result.ruleId,
        uri: result.locations?.[0]?.physicalLocation?.artifactLocation?.uri
      }
      omitted.set(JSON.stringify(finding), finding)
      return false
    })

    run.properties = {
      ...run.properties,
      analysisscope: 'diff',
      diff: { files, omitted: [...omitted.values()] }
    }
  }
  return sarif
}
