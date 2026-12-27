const key = value => value.normalize('NFC').toLowerCase();
const sameId = (left, right) => left?.toUpperCase() === right?.toUpperCase();

/** The path that Goodnotes Auto Backup uses for a notebook, relative to the backup destination. */
export const backupPath = documentPath => documentPath.slice(1) + '.pdf';

/**
 * Explains why the PDF at a backup path may belong to another notebook, or returns null.
 * Auto Backup names files by path only. Two notebooks at one path overwrite each other, and a file
 * at a path that another notebook used before can still show that notebook. Page counts prove nothing.
 * `reviewed` is a former path that the user linked explicitly. It does not excuse two current owners.
 */
export function backupConflict(backup, documentId, notebooks, bindings, reviewed) {
  const wanted = key(backup);
  if (notebooks.some(item => !sameId(item.id, documentId) && key(backupPath(item.path)) === wanted)) {
    return `Two Goodnotes notebooks use the backup path ${backup}. Rename one of them in Goodnotes.`;
  }
  if ((!reviewed || key(reviewed) !== wanted) && bindings.some(binding => !sameId(binding.documentId, documentId) && binding.formerBackups?.some(path => key(path) === wanted))) {
    return `Another notebook used the backup path ${backup} before. Rename this notebook in Goodnotes, or check the backup and use sync relink.`;
  }
  return null;
}
