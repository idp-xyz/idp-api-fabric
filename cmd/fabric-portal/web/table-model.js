// What the data tables decide without a page: how values sort, what a pager
// shows, and how sorting and paging are written in an address.

const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export const comparers = {
  text: (a, b) => collator.compare(String(a), String(b)),
  number: (a, b) => a - b,
  // Instants as Date, milliseconds or RFC 3339.
  time: (a, b) => new Date(a) - new Date(b),
};

// leafColumns are the columns that hold values, those of groups among them.
export function leafColumns(columns) {
  return columns.flatMap(column => column.columns ? leafColumns(column.columns) : [column]);
}

// knownSort is what of a sort the table can do: an address may name anything.
export function knownSort(sort, columns) {
  const sortable = new Set(leafColumns(columns).filter(column => column.sort).map(column => column.id));
  return (sort || []).filter(item => sortable.has(item.id));
}

export function pageCount(total, size) {
  return Math.max(1, Math.ceil(total / size));
}

// pageSlots are the page numbers to offer, at most seven places: the first,
// the last, those around the current one and "…" for what is left out. Pages
// count from 1.
export function pageSlots(current, count) {
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  if (count <= 7) return range(1, count);
  if (current <= 4) return [...range(1, 5), "…", count];
  if (current >= count - 3) return [1, "…", ...range(count - 4, count)];
  return [1, "…", current - 1, current, current + 1, "…", count];
}

// rangeText says which of how many are shown. index counts from 0.
export function rangeText(index, size, total, noun = "条") {
  if (total <= size && !index) return "共 " + total + " " + noun;
  const first = index * size + 1;
  return "第 " + first + "–" + Math.min(total, first + size - 1) + " " + noun + "，共 " + total + " " + noun;
}

// pageForSize is the page of the new size that holds what was first on show.
export function pageForSize(index, size, next) {
  return Math.floor(index * size / next);
}

// cursorPages reads a list that is paged by tokens. Pages read stay, so that
// going back is immediate; one asked for beyond them is walked to. fetch takes
// (token, size, signal) and answers { items, next_page_token }. One of these
// holds for one set of filters and one page size.
export function cursorPages(fetch, size) {
  const pages = [];
  return {
    size,
    // read answers the page at index, or the last one where the list ends
    // before it.
    async read(index, signal) {
      while (pages.length <= index && (!pages.length || pages.at(-1).next)) {
        const at = pages.length;
        const result = await fetch(at ? pages[at - 1].next : "", size, signal);
        signal?.throwIfAborted();
        // Two readers may have asked for the same page: the first one stays.
        pages[at] ||= { items: result.items, next: result.next_page_token || "" };
      }
      const at = Math.min(index, pages.length - 1);
      return { index: at, items: pages[at].items, more: Boolean(pages[at].next) };
    },
  };
}

// writeTableQuery is what of a table's state differs from how it opens. The
// page is written from 1.
export function writeTableQuery(state, opens = {}) {
  const sort = sortText(state.sort);
  return {
    sort: sort === sortText(opens.sort) ? "" : sort,
    page: state.page ? String(state.page + 1) : "",
    size: state.size && state.size !== opens.size ? String(state.size) : "",
  };
}

// readTableQuery is the state an address names, over how the table opens.
// What it names that the table does not offer is left out.
export function readTableQuery(query, opens = {}, sizes = [25, 50, 100]) {
  const page = Number(query.page);
  const size = Number(query.size);
  return {
    sort: query.sort ? [{ id: query.sort.replace(/^-/, ""), desc: query.sort.startsWith("-") }] : opens.sort || [],
    page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
    size: sizes.includes(size) ? size : opens.size || sizes[0],
  };
}

function sortText(sort) {
  return sort?.length ? (sort[0].desc ? "-" : "") + sort[0].id : "";
}
