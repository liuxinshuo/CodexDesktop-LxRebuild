const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vm = require("node:vm");
const { patchSidebarPagination, fillRecentCatalog } = require("./patch-sidebar-pagination");

const fixture = `function sidebar(input){
  let {catalogPageScope:page, unreadsOnly:unread}=input;
  const [unused]=hooks.useState(null);
  const store={get:()=>model};
  const state=read(layoutSelector, options);
  const {layout: lists,conversationByKey: lookup}=state;
  const {reader,cloud,collapsed,projectCollapsed}=input;
  const chatLabel="sidebarElectron.chatGptWork.recents";
  const nav=[navigation(\`projects\`,lists.projectKeys),navigation("chats",lists.chatKeys)];
  let chats=jsx(section,{label:chatLabel,sectionKey:"chats",collapsed,onCollapsedChange:value=>save(store,"chats",value),children:[
    jsx(list,{keys:lists.chatKeys,forcedVisibleItemKey:"outside-page",maxItems:10,hasMoreItems:unread?false:input.hasMore,
      isLoadingMore:true,paginationMode:"infiniteScroll",onLoadMore:n=>load({catalogReader:reader,pageScope:page,pageSize:n,
        canFetchNextConversationPage:cloud.canFetchNextConversationPage,fetchNextConversationPage:cloud.fetchNextConversationPage})})
  ]});
  let projects=jsx(section,{sectionKey:\`threads\`,collapsed:projectCollapsed,onCollapsedChange:value=>save(store,"threads",value),children:[
    jsx(list,{keys:lists.projectKeys,maxItems:5,expanded:true,revealAllOnExpand:true})
  ]});
  return {chats:chats.children[0],projects:projects.children[0],nav};
}`;

const archivedFixture = fixture
  .replace(/let chats=jsx\(section,\{[^\n]+children:\[/, "const recentList=jsx(section,{children:[")
  .replace("  let projects=", `  let chats=jsx(section,{label:chatLabel,sectionKey:"chats",collapsed,
    onCollapsedChange:value=>save(store,"chats",value),children:input.archived?jsx(section,{children:["archive"]}):recentList});
  let projects=`)
  .replace("chats:chats.children[0]", "chats:chats.children.children[0]")
  .replace(/navigation\(/g, "navigation(input,");

const aliasedFixture = archivedFixture
  .replace("  const nav=", "  const recentKeys=[...lists.chatKeys].reverse();\n  const nav=")
  .replace("keys:lists.chatKeys", "keys:recentKeys")
  .replace("const recentList=jsx(section,{children:[", "const recentListProps={}, recentList=jsx(section,{...recentListProps,children:[")
  .replace(
    "  let chats=jsx(section",
    '  const recentContent=input.archived?jsx(section,{children:["archive"]}):recentList;\n  let chats=jsx(section'
  )
  .replace('children:input.archived?jsx(section,{children:["archive"]}):recentList', "children:recentContent");

const currentFixture = aliasedFixture
  .replace("const recentKeys=[...lists.chatKeys].reverse();", "const recents={recentKeys:[...lists.chatKeys].reverse()},pageStatus={hasMore:input.hasMore};")
  .replace("keys:recentKeys", "keys:recents.recentKeys")
  .replace("hasMoreItems:unread?false:input.hasMore", "isUnpaged:()=>true,hasMoreItems:pageStatus.hasMore");

function createSidebarRenderer(code, model) {
  const state = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      state[index] ??= initial;
      return [state[index], (update) => { state[index] = typeof update === "function" ? update(state[index]) : update; }];
    },
    useEffect(effect) { effect(); },
  };
  const sidebar = vm.runInNewContext(code + ";sidebar", {
    hooks, model, read: () => model, layoutSelector: null, options: null, section: null, list: null,
    jsx: (_, props) => props, navigation: (...args) => args.at(-1),
  });
  return (prefs = {}) => { cursor = 0; return sidebar({ cloud: {}, ...prefs }); };
}

async function verifyPagination(inputFixture, withArchive, reordered = false, withUnreadFilter = true) {
  const { code } = patchSidebarPagination(inputFixture);
  assert.deepEqual(patchSidebarPagination(code), { code, status: "already-patched" });
  assert.throws(() => patchSidebarPagination(inputFixture.replace("conversationByKey", "renamed")), /upstream review required/);

  const keys = Array.from({ length: 16 }, (_, index) => String(index));
  const render = createSidebarRenderer(code, { layout: { projectKeys: keys, chatKeys: keys } });
  let { projects, chats, nav } = render();
  assert.equal(projects.keys, keys);
  assert.deepEqual(Array.from(chats.keys), reordered ? keys.slice().reverse() : keys);
  assert.equal(chats.forcedVisibleItemKey, undefined);
  assert.equal(chats.isUnpaged, undefined);
  assert.equal(Boolean(chats.isLoadingMore), false);
  assert.equal(chats.paginationMode, "button");
  assert.deepEqual(Array.from(nav, ({ length }) => length), [5, 5]);
  assert.deepEqual(Array.from(nav[1]), Array.from(chats.keys).slice(0, 5));
  await projects.onLoadMore();
  await chats.onLoadMore();
  ({ projects, chats } = render());
  assert.deepEqual([projects.maxItems, chats.maxItems], [10, 10]);
  render({ collapsed: true });
  ({ projects, chats } = render());
  assert.deepEqual([projects.maxItems, chats.maxItems], [10, 5]);
  render({ projectCollapsed: true });
  assert.equal(render().projects.maxItems, 5);
  if (withUnreadFilter) {
    const unreads = render({ unreadsOnly: true });
    assert.equal(unreads.chats.paginationMode, "infiniteScroll");
    assert.deepEqual(Array.from(unreads.nav[1]), keys);
  }
  if (withArchive) {
    let reads = 0;
    const reader = {
      async ensurePage() { reads++; },
      async waitForInitialMaterialization() {},
    };
    assert.equal(render({ archived: true, catalogPageScope: {}, reader }).chats, "archive");
    assert.equal(reads, 0);
  }
}

test("projects and recents open at five, increase by five, and reset independently", () => verifyPagination(fixture));
test("paginate the separate recents fragment without loading it in archive mode", () => verifyPagination(archivedFixture, true));
test("paginate aliased recents and navigate the same visible keys", () => verifyPagination(aliasedFixture, true, true));
test("paginate current recents using its filtered keys and page status", () => verifyPagination(currentFixture, true, true, false));

test("show more loads the next recents page with the Windows catalog reader", async () => {
  const keys = Array.from({ length: 10 }, (_, index) => String(index));
  const model = { layout: { projectKeys: [], chatKeys: keys.slice(0, 5) } };
  const scope = { key: "recents" };
  const reader = {
    async ensurePage() {},
    async waitForInitialMaterialization() {},
    getKeys: () => model.layout.chatKeys,
    getPageState: () => ({ hasMore: model.layout.chatKeys.length < keys.length }),
    async loadMore(page) {
      assert.equal(page, scope);
      model.layout.chatKeys = keys;
    },
  };
  const render = createSidebarRenderer(patchSidebarPagination(currentFixture).code, model);
  const prefs = { reader, catalogPageScope: scope, hasMore: true };
  const { chats } = render(prefs);
  assert.equal(chats.maxItems, 5);
  await chats.onLoadMore();
  const expanded = render(prefs);
  assert.equal(expanded.chats.maxItems, 10);
  assert.equal(expanded.nav[1].length, 10);
  assert.equal(expanded.chats.isLoadingMore, undefined);
});

for (const [version, layout] of [
  ["26.1215", "let a=o.read(iw.O,v),{layout:p,entries:q,projectFilters:r}=a"],
  ["26.1218", "let a=o.get(sv.Q,{...v,includeAllProjects:!0}).layout.pinnedKeys.filter(k=>k)"],
]) test(`${version} 拆分列表独立分页并补齐最近会话`, async () => {
  const input = `function List(props){return props}
    function context(e){let {chatsCollapsed:g,projectionOptions:v}=e,w=(0,hooks.useRef)(null);
      ${layout}}
    const recent=function(e,{data:t,chatsArchiveGroup:n,displayedRecentKeys:r,hasDraft:i},s,l,o){
      let {catalogReader:d,catalogPageScope:c}=t;
      return(0,a.jsx)(List,{...t,allowCodexThreadProjectDrag:!0,keys:r,hasMoreItems:l.hasMore,
        onLoadMore:e=>load({catalogReader:d,pageScope:c,fetchNextConversationPage:t.fetchNextConversationPage})})};
    function projects(h){return(0,a.jsx)(List,{...h,afterItemsNode:null,expanded:h.showAllProjects,keys:h.keys})}`;
  const {code} = patchSidebarPagination(input);
  assert.equal(patchSidebarPagination(code).status, "already-patched");
  assert.throws(() => patchSidebarPagination(input.replace(layout,"")), /layout query, found 0/);
  assert.throws(() => patchSidebarPagination(input.replace(layout, `{${layout}}{${layout}}`)), /layout query, found 2/);
  assert.throws(() => patchSidebarPagination(input.replace("pageScope:c","other:c")), /upstream review/);
  const keys = ["1","2","3","4","5"], state = new Map();
  let slot;
  const hooks = { useEffect: effect => effect(), useState(initial) {
    const key = slot++;
    return [state.get(key) ?? initial, value => state.set(key,value)];
  }};
  const api = vm.runInNewContext(code + ";({projects,recent})", {hooks, iw:{O:"query"}, sv:{Q:"query"}, a:{jsx:(type,props)=>type(props)}});
  const data = {projectionOptions:{sidebarMode:"codex"}, chatGptSource:{}, catalogPageScope:{}, catalogReader:{
    async ensurePage(){}, async waitForInitialMaterialization(){}, getKeys:()=>keys,
    getPageState:()=>({hasMore:keys.length<10}), async loadMore(){keys.push("6","7","8","9","10")},
  }};
  const store = {get(query, options) {
    assert.equal(query, "query");
    assert.equal(options, data.projectionOptions);
    return {layout:{chatKeys:keys}};
  }};
  const chats = () => { slot=0; return api.recent(store, {data,displayedRecentKeys:keys}, null, {hasMore:true}); };
  const projects = () => { slot=2; return api.projects({keys,showAllProjects:true}); };
  assert.equal(chats().maxItems,5);
  await chats().onLoadMore();
  assert.equal(keys.length,10);
  assert.equal(chats().maxItems,10);
  assert.equal(projects().maxItems,5);
  await projects().onLoadMore();
  assert.equal(projects().maxItems,10);
});

test("Windows CLI patches both embedded and separate webview assets", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-webview-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(scripts);
  for (const name of ["patch-util.js", "patch-sidebar-pagination.js"]) {
    fs.copyFileSync(path.join(__dirname, name), path.join(scripts, name));
  }
  const run = () => execFileSync(process.execPath, [path.join(scripts, "patch-sidebar-pagination.js"), "win"], {
    env: { ...process.env, NODE_PATH: path.join(__dirname, "..", "node_modules") },
  });

  for (const layout of ["_asar", "_webview"]) {
    const assets = path.join(root, "src", "win", layout, "webview", "assets", "async");
    fs.mkdirSync(assets, { recursive: true });
    const bundle = path.join(assets, "sidebar.js");
    fs.writeFileSync(bundle, archivedFixture, "utf8");
    run();
    assert.match(fs.readFileSync(bundle, "utf8"), /lx-sidebar-pagination-v1/);
  }
});

test("recents publish deferred results and advance across filtered pages", async () => {
  const rows = Array.from({ length: 17 }, (_, index) => index < 2 || index >= 12);
  let cached = rows.slice(0, 2);
  let fetched = cached;
  let reads = 0;
  const reader = {
    async ensurePage() { fetched = rows.slice(0, 10); },
    async waitForInitialMaterialization() { cached = fetched; },
    getEntries: () => cached,
    getPageState: () => ({ hasMore: true }),
    async loadMore(_, count) { reads++; cached = rows.slice(0, cached.length + count); },
  };
  const visibleCount = () => cached.filter(Boolean).length;
  assert.equal(visibleCount(), 2);
  await fillRecentCatalog(reader, { key: "recents" }, 5, visibleCount, () => false);
  assert.equal(Math.min(5, visibleCount()), 5);
  await fillRecentCatalog(reader, { key: "recents" }, 10, visibleCount, () => false);
  assert.equal(visibleCount(), 7);
  assert.equal(reads, 3, "stop when the source stops advancing");
});
