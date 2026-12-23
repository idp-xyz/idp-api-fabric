// The data table of the portal: TanStack Table keeps the state of sorting,
// paging and hidden columns, and this draws it as a <table>. Narrow, each row
// is a card with the column names before the values.
//
//   const table = dataTable({ id, caption, columns, rowId, ... });
//   table.setRows(rows);
//
// A column is { id, header, cell(row) → Node|string, value(row), sort:
// "text"|"number"|"time", firstSort, className, hideable, hidden, rowHeader,
// label, card: "head"|"lead", columns: [...] }. As a card, "head" columns make
// its first line and "lead" the line under it, both without their names.
import { pager } from "./pager.js";
import { popover } from "./popover.js";
import {
  columnVisibilityFeature, constructTable, createPaginatedRowModel, createSortedRowModel, rowPaginationFeature,
  rowSortingFeature, storeReactivityBindings, tableFeatures,
} from "./tanstack-table.js";
import { comparers, knownSort, leafColumns, pageCount, pageForSize } from "./table-model.js";
import { announce, toast } from "./ui.js";
import { button, icon, node } from "./workbench.js";

const features = tableFeatures({
  coreReactivityFeature: storeReactivityBindings(),
  columnVisibilityFeature,
  rowSortingFeature,
  rowPaginationFeature,
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
});

const stored = id => "fabric.table." + id;

function readChoices(id) {
  try {
    return JSON.parse(localStorage.getItem(stored(id))) || {};
  } catch {
    return {};
  }
}

// idText shows a long identifier on one line, cut short, with a button that
// copies the whole of it.
export function idText(value) {
  const box = node("span", "", "id-text");
  const code = node("code", value);
  code.title = value;
  const copy = button("", "ib", "copy");
  copy.setAttribute("aria-label", "复制 " + value);
  copy.title = "复制";
  copy.dataset.f = "copy-" + value;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast("已复制");
    } catch {
      window.getSelection().selectAllChildren(code);
      toast("已选中，请手动复制");
    }
  };
  box.append(code, copy);
  return box;
}

export function dataTable({
  id, caption, captionVisible = false, columns, rowId, rowProps, headProps, group, mode = "client",
  page = false, sort = [], stack = "48rem", empty = { text: "没有记录。" }, noun = page?.noun || "条", onChange,
}) {
  const server = mode === "server";
  const sizes = page?.sizes || [25, 50, 100];
  const choices = readChoices(id);
  const all = leafColumns(columns);
  const visibility = () => Object.fromEntries(all.map(column =>
    [column.id, column.hideable && column.id in choices ? Boolean(choices[column.id]) : !column.hidden]));

  const define = (column, parent) => column.columns ? {
    id: column.id, header: column.header, meta: { ...column, label: column.header },
    columns: column.columns.map(child => define(child, column)),
  } : {
    id: column.id, header: column.header,
    meta: { ...column, label: column.label || (parent ? parent.header + " · " : "") + column.header },
    accessorFn: row => (column.value ? column.value(row) : row[column.id]) ?? undefined,
    enableSorting: Boolean(column.sort),
    enableHiding: Boolean(column.hideable),
    // What has no value goes last, whichever way the sort runs.
    sortUndefined: "last",
    sortFn: (a, b, columnID) => (comparers[column.sort] || comparers.text)(a.getValue(columnID), b.getValue(columnID)),
  };

  let rows = [];
  const model = constructTable({
    features,
    columns: columns.map(column => define(column)),
    data: rows,
    getRowId: rowId ? row => String(rowId(row)) : undefined,
    manualSorting: server,
    manualPagination: server || !page,
    autoResetPageIndex: false,
    enableSortingRemoval: false,
    initialState: {
      sorting: knownSort(sort, columns),
      pagination: { pageIndex: 0, pageSize: page?.size || sizes[0] },
      columnVisibility: visibility(),
    },
  });

  const element = node("div", "", "dt");
  if (stack) {
    const narrowest = parseFloat(stack) * parseFloat(getComputedStyle(document.documentElement).fontSize);
    // Its own width, not the screen's: a side panel may leave it little.
    // Not on the page yet, it has none, and is no narrow one for that.
    new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) element.classList.toggle("cards", entry.contentRect.width <= narrowest);
    }).observe(element);
  }
  const fault = node("div", "", "dt-error");
  fault.setAttribute("role", "alert");
  fault.hidden = true;
  const grid = node("table", "", "dt-table");
  grid.setAttribute("role", "table");
  const title = node("caption", caption, captionVisible ? "" : "visually-hidden");
  const head = node("thead");
  head.setAttribute("role", "rowgroup");
  element.append(fault, grid);

  let loaded = false;
  let busy = false;
  let held = false;
  let stale = false;
  let cursor = { index: 0, more: false }; // of a server list
  let asked = false; // the reader turned the page and is to be told
  const drawn = new Map(); // row id → { original, tr }
  let shape = "";

  const sorting = () => model.atoms.sorting.get();
  const paging = () => model.atoms.pagination.get();

  function state() {
    return {
      sort: sorting().map(({ id: column, desc }) => ({ id: column, desc })),
      page: server ? cursor.index : paging().pageIndex,
      size: paging().pageSize,
      hidden: model.getAllLeafColumns().filter(column => !column.getIsVisible()).map(column => column.id),
    };
  }

  const changed = what => onChange?.(state(), what);

  // --- the columns that can be hidden --------------------------------------

  let columnsButton = null;
  if (all.some(column => column.hideable)) {
    columnsButton = node("div", "", "dt-columns");
    const control = button("", "ib", "columns");
    control.title = "选择显示的列";
    control.dataset.f = id + "-columns";
    control.setAttribute("aria-label", "选择显示的列");
    const boxes = node("div", "", "pop-checks");
    const menu = popover(control, { label: "选择显示的列", className: "dt-columns-pop", opening: drawChoices });
    const restore = button("恢复默认", "ghost small");
    restore.onclick = () => {
      for (const key of Object.keys(choices)) delete choices[key];
      setVisibility();
      drawChoices();
      boxes.querySelector("input")?.focus();
    };
    menu.element.append(node("p", "显示的列", "pop-title"), boxes, restore);
    columnsButton.append(control, menu.element);

    function drawChoices() {
      boxes.replaceChildren(...model.getAllLeafColumns().filter(column => column.getCanHide()).map((column, index) => {
        const box = node("input");
        box.type = "checkbox";
        box.checked = column.getIsVisible();
        if (!index) box.dataset.first = "";
        box.onchange = () => {
          choices[column.id] = box.checked;
          setVisibility();
        };
        const label = node("label", "", "check-row");
        label.append(box, node("span", column.columnDef.meta.label));
        return label;
      }));
    }
  }

  function setVisibility() {
    model.setColumnVisibility(visibility());
    try {
      localStorage.setItem(stored(id), JSON.stringify(choices));
    } catch { /* kept for this page only */ }
    render();
    changed("columns");
  }

  // --- paging ---------------------------------------------------------------

  const bar = page ? pager({ id: id + "-page", label: caption, to: turn, resize }) : null;
  if (bar) element.append(bar.element);

  // The top of the table comes back into view; the focus stays on the pager.
  function rise() {
    const scroller = element.closest("#main");
    if (scroller && element.getBoundingClientRect().top < scroller.getBoundingClientRect().top) {
      element.scrollIntoView({ block: "start" });
    }
  }

  function turn(index) {
    if (server) {
      asked = true;
      onChange?.({ ...state(), page: index }, "page");
      return;
    }
    model.setPageIndex(index);
    render();
    rise();
    announce("第 " + (index + 1) + " 页");
    changed("page");
  }

  function resize(size) {
    const before = state();
    const index = pageForSize(before.page, before.size, size);
    model.setPagination({ pageIndex: index, pageSize: size });
    if (server) {
      asked = true;
      onChange?.({ ...state(), page: index }, "size");
      return;
    }
    render();
    changed("size");
  }

  // --- drawing --------------------------------------------------------------

  function sortBy(column) {
    const now = sorting().find(item => item.id === column.id);
    const desc = now ? !now.desc : column.columnDef.meta.firstSort === "desc";
    model.setSorting([{ id: column.id, desc }]);
    if (page && !server) model.setPageIndex(0);
    render();
    announce("按" + column.columnDef.meta.label + (desc ? "降序" : "升序") + "排列");
    changed("sort");
  }

  function headCell(header) {
    const column = header.column;
    const meta = column.columnDef.meta;
    const cell = node("th", "", meta.className);
    cell.setAttribute("role", "columnheader");
    cell.scope = column.columns.length ? "colgroup" : "col";
    cell.colSpan = header.colSpan;
    cell.rowSpan = header.rowSpan;
    if (column.getCanSort()) {
      const order = sorting().find(item => item.id === column.id);
      const control = button(meta.header, "dt-sort");
      control.append(icon(order ? order.desc ? "down" : "up" : "sort"));
      control.dataset.f = id + "-sort-" + column.id;
      control.onclick = () => sortBy(column);
      if (order) cell.setAttribute("aria-sort", order.desc ? "descending" : "ascending");
      cell.append(control);
    } else {
      cell.append(meta.header);
    }
    headProps?.(meta, cell);
    return cell;
  }

  function bodyCell(row, column) {
    const meta = column.columnDef.meta;
    const cell = node(meta.rowHeader ? "th" : "td", "", meta.className);
    cell.setAttribute("role", meta.rowHeader ? "rowheader" : "cell");
    if (meta.rowHeader) cell.scope = "row";
    cell.dataset.label = meta.label;
    if (meta.card) cell.dataset.card = meta.card;
    const content = node("div", "", "dt-value");
    content.append((meta.cell ? meta.cell(row.original) : row.getValue(column.id)) ?? "—");
    cell.append(content);
    return cell;
  }

  function rowElement(row, visible) {
    const kept = drawn.get(row.id);
    if (kept?.original === row.original) return kept.tr;
    const tr = node("tr");
    tr.setAttribute("role", "row");
    tr.dataset.row = row.id;
    tr.append(...visible.map(column => bodyCell(row, column)));
    rowProps?.(row.original, tr);
    drawn.set(row.id, { original: row.original, tr });
    return tr;
  }

  // A row across the whole table: a group's title, or that there is nothing.
  function across(className, tag, content, width, scope) {
    const tr = node("tr", "", className);
    tr.setAttribute("role", "row");
    const cell = node(tag);
    cell.setAttribute("role", tag === "th" ? "rowheader" : "cell");
    cell.colSpan = width;
    if (scope) cell.scope = scope;
    cell.append(...content);
    tr.append(cell);
    return tr;
  }

  function bodies(visible) {
    const made = [];
    const body = () => {
      const item = node("tbody");
      item.setAttribute("role", "rowgroup");
      made.push(item);
      return item;
    };
    const shown = loaded ? model.getRowModel().rows : [];
    if (!loaded) {
      if (busy) {
        const skeleton = body();
        for (let i = 0; i < 6; i++) {
          const tr = node("tr", "", "dt-skeleton");
          tr.setAttribute("aria-hidden", "true");
          tr.append(...visible.map(() => {
            const cell = node("td");
            cell.append(node("span"));
            return cell;
          }));
          skeleton.append(tr);
        }
      }
      return made;
    }
    if (!shown.length) {
      const words = typeof empty === "function" ? empty() : empty;
      const content = [node("p", words.text)];
      if (words.action) {
        const control = button(words.action.label);
        control.dataset.f = id + "-empty";
        control.onclick = words.action.run;
        content.push(control);
      }
      body().append(across("dt-empty", "td", content, visible.length));
      return made;
    }
    let current;
    let key;
    const order = state().sort;
    for (const row of shown) {
      const belongs = group?.(row.original, order) || null;
      if (!current || (belongs?.key ?? null) !== key) {
        current = body();
        key = belongs?.key ?? null;
        if (belongs) current.append(across("dt-group", "th", [belongs.label], visible.length, "rowgroup"));
      }
      current.append(rowElement(row, visible));
    }
    for (const rowID of drawn.keys()) {
      if (!shown.some(row => row.id === rowID)) drawn.delete(rowID);
    }
    return made;
  }

  function drawPager() {
    if (!bar) return;
    const { pageIndex: index, pageSize: size } = paging();
    bar.draw(server
      ? { index: cursor.index, size, sizes, noun, more: cursor.more, busy, rows: rows.length }
      : { index, size, sizes, noun, total: rows.length });
    if (!loaded) bar.element.hidden = true;
  }

  function render() {
    if (held) {
      stale = true;
      return;
    }
    const active = element.contains(document.activeElement) ? document.activeElement : null;
    const focus = active?.dataset.f;
    if (page && !server) {
      const last = pageCount(rows.length, paging().pageSize) - 1;
      if (loaded && paging().pageIndex > last) model.setPageIndex(last);
    }
    const visible = model.getVisibleLeafColumns();
    const next = visible.map(column => column.id).join();
    if (next !== shape) {
      shape = next;
      drawn.clear();
    }
    head.replaceChildren(...model.getHeaderGroups().map(headerGroup => {
      const tr = node("tr");
      tr.setAttribute("role", "row");
      tr.append(...headerGroup.headers.filter(header => header.rowSpan !== 0).map(headCell));
      return tr;
    }));
    grid.replaceChildren(title, head, ...bodies(visible));
    // Before anything was read there is only what went wrong.
    grid.hidden = !loaded && !busy;
    drawPager();
    if (active && document.activeElement !== active) {
      const again = active.isConnected ? active : focus && element.querySelector("[data-f=\"" + CSS.escape(focus) + "\"]");
      again?.focus({ preventScroll: true });
    }
  }

  function settle(value) {
    busy = value;
    element.classList.toggle("dt-busy", busy);
    grid.setAttribute("aria-busy", String(busy));
  }

  render();
  return {
    element,
    // The button that chooses the columns, for the filter bar; null where no
    // column can be hidden.
    columnsButton,
    setRows(next) {
      rows = next;
      loaded = true;
      settle(false);
      fault.hidden = true;
      model.setOptions(options => ({ ...options, data: rows }));
      render();
    },
    // setPage says where a server list is: the page read and whether the
    // server has more. Call it before or after setRows.
    setPage({ index, more }) {
      cursor = { index, more };
      model.setPageIndex(index);
      drawPager();
      if (asked) {
        asked = false;
        rise();
        announce("第 " + (index + 1) + " 页");
      }
    },
    setState({ sort: nextSort, page: index, size, hidden }) {
      if (nextSort) model.setSorting(knownSort(nextSort, columns));
      if (size) model.setPageSize(size);
      if (index !== undefined) {
        model.setPageIndex(index);
        if (server) cursor = { ...cursor, index };
      }
      if (hidden) model.setColumnVisibility(Object.fromEntries(hidden.map(column => [column, false])));
      render();
    },
    state,
    loading(value = true) {
      settle(value);
      if (value) fault.hidden = true;
      if (loaded) drawPager();
      else render();
    },
    error(message, retry) {
      asked = false;
      settle(false);
      const again = button("重试", "small", "refresh");
      again.dataset.f = id + "-retry";
      again.onclick = retry;
      fault.replaceChildren(node("p", message), ...retry ? [again] : []);
      fault.hidden = false;
      if (loaded) drawPager();
      else render();
    },
    // hold(true) keeps the table as it is, as while something is dragged over
    // it; hold(false) draws what came meanwhile.
    hold(value = true) {
      held = value;
      if (!held && stale) {
        stale = false;
        render();
      }
    },
    // refresh draws every cell again, for cells that show more than their row.
    refresh() {
      drawn.clear();
      render();
    },
  };
}
