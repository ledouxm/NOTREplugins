/**
 * A project tile's initials (Discord's server without an icon): the first letters of its first two words, or the first
 * two of a single word (`petit-port` → `PP`, `notrecode` → `NO`). The threads plugin keeps its own for its project
 * marks (`ProjectMark`), not exported, so the layout keeps the rail's.
 */
export const initialsOf = (label: string): string => {
  const words = label.split(/[\s._-]+/).filter(word => word !== '')
  const [first, second] = words
  if (first === undefined) return '?'
  return (second === undefined ? first.slice(0, 2) : `${first.charAt(0)}${second.charAt(0)}`).toUpperCase()
}
