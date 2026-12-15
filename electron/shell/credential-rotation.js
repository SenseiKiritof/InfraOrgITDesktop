/**
 * Reconciles the locally cached credentials with the versions the instance
 * reports. A cached credential whose version changed is stale: it is removed
 * from the vault and flagged so the UI can tell the operator to download it
 * again. Exported for the unit tests; `main.js` calls it from listCredentials.
 */
function reconcileCredentialVersions(vault, instanceUrl, items) {
  const changedIds = [];
  const reconciled = (Array.isArray(items) ? items : []).map((item) => {
    let cached = vault?.get(instanceUrl, item.id);
    if (
      cached &&
      cached.version > 0 &&
      item.version > 0 &&
      cached.version !== item.version
    ) {
      vault.remove(instanceUrl, item.id);
      cached = null;
      changedIds.push(item.id);
      return { ...item, cached: false, versionChanged: true };
    }
    return { ...item, cached: Boolean(cached), versionChanged: false };
  });
  return { items: reconciled, changedIds };
}

module.exports = { reconcileCredentialVersions };
