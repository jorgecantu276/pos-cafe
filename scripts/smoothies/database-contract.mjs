import { createHash } from 'node:crypto';

// Windows packages historically shipped CRLF. Keep those bytes stable across
// Git checkouts while retaining the contract IDs already in use at the store.
const lf = (text) => text.replaceAll('\r\n', '\n');
export const canonicalDatabaseText = (text) => lf(text).replaceAll('\n', '\r\n');
const stripTransaction = (sql) => sql.replace(/^begin;\s*$/mi, '').replace(/^commit;\s*$/mi, '');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function packageDatabaseContract(snapshot, migrations) {
  return hash([canonicalDatabaseText(snapshot), ...migrations.map(([file, sql]) => [file, canonicalDatabaseText(sql)])]);
}

export function databaseMigrationPlan(snapshot, files, sources, upgrades) {
  const migrations = sources.map((sql) => stripTransaction(canonicalDatabaseText(sql)));
  const fingerprint = hash([canonicalDatabaseText(snapshot), files, migrations]);
  const firstAllowed = files.findLastIndex((name) => !upgrades.includes(name)) + 1;
  const variants = [
    [canonicalDatabaseText(snapshot), migrations],
    [lf(snapshot), sources.map((sql) => stripTransaction(lf(sql)))],
    // The original local receipt build had only its new exchange-rate file
    // checked out with LF. Recognize that observed identity without guessing.
    [canonicalDatabaseText(snapshot), sources.map((sql, index) => stripTransaction(
      files[index] === '202612020030_smoothies_editable_rate.sql' ? lf(sql) : canonicalDatabaseText(sql)))],
  ];
  function nextMigration(installed) {
    for (const [baseline, sql] of variants) {
      if (hash([baseline, files, sql]) === installed) return files.length;
      for (let index = firstAllowed; index < files.length; index += 1) {
        if (hash([baseline, files.slice(0, index), sql.slice(0, index)]) === installed) return index;
      }
    }
    return -1;
  }
  return { migrations, fingerprint, nextMigration };
}
