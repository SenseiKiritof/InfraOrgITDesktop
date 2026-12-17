const PAGE_UNRESPONSIVE = "La pagina non risponde.";

function safeUrl(url) {
  try {
    const target = new URL(String(url));
    return `${target.origin}${target.pathname}`;
  } catch {
    return "";
  }
}

function isAbortError(error) {
  return /ERR_ABORTED|\(-3\)/.test(String(error?.message || error || ""));
}

module.exports = { PAGE_UNRESPONSIVE, safeUrl, isAbortError };
