const key = value => value.normalize('NFC').toLowerCase();
const sameId = (left, right) => left?.toUpperCase() === right?.toUpperCase();

/** The path that Goodnotes Auto Backup uses for a notebook, relative to the backup destination. */
export const backupPath = documentPath => documentPath.slice(1) + '.pdf';

/**
 * Remembers that a notebook used a backup path. The history belongs to the profile and not to a binding,
 * so it survives when a binding is replaced or removed.
 */
export function rememberBackup(state, { backup, documentId }) {
  state.formerBackups ??= [];
  if (!state.formerBackups.some(entry => sameId(entry.documentId, documentId) && key(entry.backup) === key(backup))) {
    state.formerBackups.push({ backup, documentId });
  }
}

/**
 * Explains why the PDF at a backup path may belong to another notebook, or returns null.
 * Auto Backup names files by path only. Two notebooks at one path overwrite each other, and a file
 * at a path that another notebook used before can still show that notebook. Page counts prove nothing.
 * `reviewed` is a former path that the user linked explicitly. It does not excuse two current owners.
 * Set `inVault` if the notebook already has a vault PDF. Only then can the user confirm the path by a link.
 */
export function backupConflict({ backup, documentId, notebooks, state, reviewed, inVault }) {
  const wanted = key(backup);
  if (notebooks.some(item => !sameId(item.id, documentId) && key(backupPath(item.path)) === wanted)) {
    return `Two Goodnotes notebooks use the backup path ${backup}. Rename one of them in Goodnotes.`;
  }
  if ((!reviewed || key(reviewed) !== wanted) && state.formerBackups?.some(entry => !sameId(entry.documentId, documentId) && key(entry.backup) === wanted)) {
    return `Another notebook used the backup path ${backup} before. Rename this notebook in Goodnotes` +
      (inVault ? ', or check the backup and confirm it with sync link or sync relink.' : '.');
  }
  return null;
}
