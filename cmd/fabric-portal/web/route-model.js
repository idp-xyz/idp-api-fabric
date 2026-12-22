// What an address says of a page: "#settings/audit/<product>/result=DENIED".
// The parts of the hash that are not name=value are the path, as in the
// contract view; the others are filters, sorting and paging.

const pair = /^([a-z][a-z_]*)=([\s\S]*)$/;

// readQuery splits the decoded parts of a hash.
export function readQuery(parts) {
  const path = [];
  const query = {};
  for (const part of parts) {
    const found = pair.exec(part);
    if (found) query[found[1]] = found[2];
    else path.push(part);
  }
  return { path, query };
}

// writeQuery is the hash of a path and a query. An empty value is left out.
// "=" and ":" are allowed in a fragment and stay readable.
export function writeQuery(path, query = {}) {
  const named = Object.entries(query).filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([name, value]) => name + "=" + encodeURIComponent(value).replaceAll("%3A", ":"));
  return "#" + [...path.map(encodeURIComponent), ...named].join("/");
}
