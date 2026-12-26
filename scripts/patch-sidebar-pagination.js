#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const { relPath, webviewAssetsDir } = require("./patch-util");

const MARKER = "lx-sidebar-pagination-v1";
const RECENTS_LABEL = "sidebarElectron.chatGptWork.recents";
const PARSE = { ecmaVersion: "latest", sourceType: "module" };
const ID = "[\\w$]+";
const COMPONENT = new RegExp(`function ${ID}\\(${ID}\\)\\{[^{}]{0,800}\\{[^{}]{0,400}\\bcatalogPageScope:`, "g");

const member = (node, name) => node?.type === "MemberExpression" && !node.computed && node.property.name === name;
const property = (node, name) => node?.properties?.find((p) => (p.key?.name ?? p.key?.value) === name)?.value;
const literal = (node) => node?.type === "Literal" ? node.value :
  node?.type === "TemplateLiteral" && !node.expressions.length ? node.quasis[0].value.cooked : undefined;

function collect(node, list = []) {
  if (!node?.type) return list;
  list.push(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => collect(child, list));
    else if (typeof value === "object") collect(value, list);
  }
  return list;
}

function one(matches, what) {
  if (matches.length !== 1) throw new Error(`Sidebar pagination: expected one ${what}, found ${matches.length}; upstream review required`);
  return matches[0];
}

// 统计已发布的原始候选，跳过筛选后不可见的记录，并在读不到新候选时退出。
async function fillRecentCatalog(reader, scope, limit, visibleCount, cancelled) {
  if (!reader || !scope) return;
  await Promise.all([reader.ensurePage(scope, Math.max(10, limit)), reader.waitForInitialMaterialization()]);
  const scopes = [scope, ...(scope.materializationScopes ?? [])];
  // 新版目录读取器提供 getKeys，旧版仍使用 getEntries。
  const readPage = reader.getKeys ?? reader.getEntries;
  const loadedCount = () => scopes.reduce((total, page) => total + (readPage.call(reader, page)?.length ?? 0), 0);
  while (!cancelled() && visibleCount() < limit && reader.getPageState(scope).hasMore) {
    const before = loadedCount();
    await reader.loadMore(scope, Math.max(10, limit - visibleCount()));
    if (loadedCount() <= before) break;
  }
}

// 26.1215 的两个列表分别由编译器缓存。把状态放在列表外层，避免改写缓存依赖。
function patchSplitLists(code) {
  const match = (pattern, what) => one([...code.matchAll(pattern)], what);
  const recent = match(/\(0,([\w$]+)\.jsx\)\(([\w$]+),\{\.\.\.[\w$]+,allowCodexThreadProjectDrag:!0,/g, "recents renderer");
  const project = match(/\(0,([\w$]+)\.jsx\)\(([\w$]+),\{\.\.\.[\w$]+,afterItemsNode:[^;]{0,800}?expanded:[\w$]+\.showAllProjects,/g, "projects renderer");
  const [, jsx, list] = recent;
  const [, react] = match(/chatsCollapsed:[\w$]+,projectionOptions:[^;]{0,250}?\(0,([\w$]+)\.useRef\)/g, "sidebar React binding");
  // 26.1218 不再就地查询布局。从置顶排序中只取同一查询的标识，保留最近会话自己的 projectionOptions。
  const direct = [...code.matchAll(/=[\w$]+\.[\w$]+\(([\w$]+\.[\w$]+),[\w$]+\),\{layout:[\w$]+,entries:[\w$]+,projectFilters:/g)];
  const [, query] = direct.length ? one(direct, "layout query") :
    match(/\.get\(([\w$]+\.[\w$]+),\{\.\.\.[\w$]+,includeAllProjects:!0\}\)\.layout\.pinnedKeys\b/g, "layout query");
  const [, store, data] = match(/function\(([\w$]+),\{data:([\w$]+),chatsArchiveGroup:[\w$]+,displayedRecentKeys:[\w$]+,hasDraft:[\w$]+\},/g, "recents context");
  const props = acorn.parseExpressionAt(code, recent.index + recent[0].indexOf("{"), PARSE);
  const options = property(props, "onLoadMore")?.body?.arguments?.[0];
  const reader = property(options, "catalogReader"), scope = property(options, "pageScope");
  const at = code.lastIndexOf(`function ${list}(`, Math.min(project.index, recent.index));
  if (at < 0 || project[1] !== jsx || project[2] !== list || code.includes("__lxPagedList") ||
      reader?.type !== "Identifier" || scope?.type !== "Identifier" || !member(property(props, "hasMoreItems"), "hasMore") ||
      !member(property(options, "fetchNextConversationPage"), "fetchNextConversationPage")) {
    throw new Error("Sidebar pagination: unknown split lists; upstream review required");
  }
  // 原生列表按 navigationListId 发布可见键。传入完整 keys 保留拖拽顺序。
  const wrapper = `/* ${MARKER} */function __lxPagedList({__lxCatalog, ...props}){
    const [limit,setLimit]=${react}.useState(5),[busy,setBusy]=${react}.useState(false);
    const {reader,scope,visible}=__lxCatalog??{},fill=${fillRecentCatalog.toString()};
    ${react}.useEffect(()=>{
      if(!reader||!scope)return;
      let cancelled=false;
      fill(reader,scope,5,visible,()=>cancelled).catch(()=>{});
      return()=>{cancelled=true};
    },[reader,scope]);
    return (0,${jsx}.jsx)(${list},{...props,expanded:false,forcedVisibleItemKey:void 0,isUnpaged:void 0,
      revealAllOnExpand:false,onExpandedChange:void 0,maxItems:limit,paginationMode:"button",
      hasMoreItems:props.keys.length>limit||!!props.hasMoreItems,isLoadingMore:busy||props.isLoadingMore,
      onLoadMore:async()=>{
        if(busy)return;
        const loaded=props.keys.length,next=Math.min(limit,loaded)+5;
        setLimit(next);
        if(next<=loaded||!__lxCatalog)return;
        setBusy(true);
        try{
          const cloud=props.chatGptSource;
          await Promise.all([fill(reader,scope,next,visible,()=>false),
            cloud.canFetchNextConversationPage?cloud.fetchNextConversationPage(next-loaded):void 0]);
        }finally{setBusy(false)}
      }});
  }`;
  const catalog = `__lxCatalog:{reader:${reader.name},scope:${scope.name},visible:()=>${store}.get(${query},${data}.projectionOptions).layout.chatKeys.length},`;
  for (const hit of [recent, project].sort((a,b) => b.index-a.index)) {
    const start = hit.index + hit[0].indexOf(")(") + 2;
    code = code.slice(0,start) + "__lxPagedList,{" + (hit === recent ? catalog : "") + code.slice(start + list.length + 2);
  }
  code = code.slice(0,at) + wrapper + code.slice(at);
  acorn.parse(code, PARSE);
  return { code, status: "patched" };
}

function patchSidebarPagination(code) {
  if (code.includes(`/* ${MARKER} */`)) return { code, status: "already-patched" };
  if (code.includes("displayedRecentKeys:") && code.includes("chatsArchiveGroup:")) return patchSplitLists(code);
  const source = (node) => node && code.slice(node.start, node.end);
  const component = one([...code.matchAll(COMPONENT)].map(({ index }) => acorn.parseExpressionAt(code, index, PARSE))
    .filter((node) => source(node).includes(RECENTS_LABEL)), "unified sidebar component");
  const nodes = collect(component.body);
  const objects = nodes.filter((node) => node.type === "ObjectExpression");
  const calls = nodes.filter((node) => node.type === "CallExpression");
  const variables = nodes.filter((node) => node.type === "VariableDeclarator");
  const statements = component.body.body;
  const declarations = statements.flatMap((node) => node.declarations ?? []);
  const edits = [];
  const replace = (node, value) => edits.push({ start: node.start, end: node.end, value });
  const insert = (at, value) => edits.push({ start: at, end: at, value });
  const append = (node, value) => insert(node.properties.at(-1).end, `,${value}`);

  function resolveRender(node) {
    if (node?.type !== "Identifier") return node;
    return one(declarations.filter(({ id, init }) => id.name === node.name && init?.end < node.start),
      "recents fragment").init;
  }

  function findSection(sectionKey, listKey) {
    const section = one(objects.filter((node) => literal(property(node, "sectionKey")) === sectionKey &&
      property(node, "onCollapsedChange")), `${sectionKey} section`);
    const recents = sectionKey === "chats";
    const children = recents ? resolveRender(property(section, "children")) : property(section, "children");
    const hasListKeys = (node) => {
      const keys = property(node, "keys");
      return member(keys, listKey) || (recents && (keys?.type === "Identifier" || member(keys, "recentKeys")) &&
        property(node, "hasMoreItems") && property(property(node, "onLoadMore")?.body?.arguments?.[0], "catalogReader"));
    };
    let lists = collect(children).filter(hasListKeys);
    let archived;
    // 归档分支渲染独立组件，普通最近列表可以先存入局部变量。
    if (recents && lists.length === 0 && children?.type === "ConditionalExpression" &&
        children.alternate.type === "Identifier") {
      lists = collect(resolveRender(children.alternate)).filter(hasListKeys);
      archived = source(children.test);
    }
    const list = one(lists, `${sectionKey} list`);
    return { section, list, keys: source(property(list, "keys")), collapsed: source(property(section, "collapsed")), archived };
  }
  const project = findSection("threads", "projectKeys");
  const chats = findSection("chats", "chatKeys");
  const oldMore = property(chats.list, "hasMoreItems");
  const oldLoader = property(chats.list, "onLoadMore");
  const oldLoadOptions = oldLoader?.body?.arguments?.[0];
  const reader = source(property(oldLoadOptions, "catalogReader"));
  const scope = source(property(oldLoadOptions, "pageScope"));
  const cloud = property(oldLoadOptions, "fetchNextConversationPage")?.object;
  const hasCloud = source(property(oldLoadOptions, "canFetchNextConversationPage"));
  const fetchCloud = source(property(oldLoadOptions, "fetchNextConversationPage"));
  const scopeDecl = one(variables.filter(({ id }) => property(id, "layout") && property(id, "conversationByKey")), "sidebar layout selector result");
  const query = one(variables.filter(({ id }) => source(id) === source(scopeDecl.init)), "sidebar layout selector").init;
  const react = one([...new Set(calls.flatMap(({ callee }) => {
    const target = callee.type === "SequenceExpression" ? callee.expressions.at(-1) : callee;
    return member(target, "useState") ? [source(target.object)] : [];
  }))], "React hooks binding");

  const collapseHandler = property(chats.section, "onCollapsedChange");
  const callbacks = collapseHandler.type === "Identifier" ? nodes.filter((node) =>
    node.type === "AssignmentExpression" && node.left.name === collapseHandler.name).map(({ right }) => right) : [collapseHandler];
  const collapse = one(callbacks.flatMap((callback) => collect(callback).filter((node) => node.type === "CallExpression" &&
    literal(node.arguments[1]) === "chats" && node.arguments[2]?.name === callback.params?.[0]?.name)), "recents collapse setter");
  const store = source(collapse.arguments[0]);
  // 旧版单独渲染未读列表，新版普通列表直接使用分页状态的 hasMore。
  const unread = oldMore?.type === "ConditionalExpression" ? source(oldMore.test) : null;
  const recentMore = unread ? oldMore.alternate : oldMore;
  if (!project.collapsed || !chats.collapsed || !reader || !scope || !cloud || !hasCloud || !fetchCloud ||
      !member(property(oldLoadOptions, "fetchNextConversationPage"), "fetchNextConversationPage") ||
      (!unread && !member(recentMore, "hasMore")) ||
      query?.type !== "CallExpression" || query.arguments.length !== 2 || source(component).includes("__lx")) {
    throw new Error("Sidebar pagination: cannot resolve chat loading and section state; upstream review required");
  }

  // 在组件顶层创建状态，保留拖拽所用的完整键序列。
  insert(component.body.start + 1, `/* ${MARKER} */
    const __lxPageSize=5;
    const [__lxProjects,__lxSetProjects]=(0,${react}.useState)(__lxPageSize);
    const [__lxRecents,__lxSetRecents]=(0,${react}.useState)(__lxPageSize);
    const [__lxLoading,__lxSetLoading]=(0,${react}.useState)(false);
  `);
  const startsSection = (node, section) => node.start <= section.start && section.end <= node.end;
  const recentStatement = one(statements.filter((node) => startsSection(node, chats.list)), "recents render statement");
  if (!recentStatement.declarations?.some(({ init }) => init?.arguments?.[1] && startsSection(init.arguments[1], chats.list)) ||
      !declarations.some(({ init }) => init?.arguments?.[1] === project.section)) {
    throw new Error("Sidebar pagination: section render moved into a memoized expression; upstream review required");
  }
  const paused = [chats.archived, unread, chats.collapsed].filter(Boolean);
  insert(recentStatement.start, `
    if(${project.collapsed}&&__lxProjects!==__lxPageSize)__lxSetProjects(__lxPageSize);
    if(${chats.collapsed}&&__lxRecents!==__lxPageSize)__lxSetRecents(__lxPageSize);
    const __lxFill=${fillRecentCatalog.toString()};
    const __lxVisible=()=>${store}.get(${query.arguments.map(source).join(",")}).layout.chatKeys.length;
    (0,${react}.useEffect)(()=>{
      if(${paused.map((test) => `(${test})||`).join("")}!${reader}||!${scope})return;
      let cancelled=false;
      __lxFill(${reader},${scope},__lxPageSize,__lxVisible,()=>cancelled).catch(()=>{});
      return()=>{cancelled=true};
    },[${paused.join(",")},${reader},${scope},${store},${source(query.arguments[1])}]);
  `);

  append(project.list, `expanded:false,forcedVisibleItemKey:void 0,revealAllOnExpand:false,onExpandedChange:void 0,
    maxItems:__lxProjects,paginationMode:"button",hasMoreItems:${project.keys}.length>__lxProjects,
    onLoadMore:async()=>{__lxSetProjects(limit=>limit+__lxPageSize)}`);
  // 新版用 isUnpaged 放行部分列表项，固定页长时一并关闭。
  const recentProps = `expanded:false,forcedVisibleItemKey:void 0,onExpandedChange:void 0,boundedLivePaging:false,isUnpaged:void 0,
    maxItems:__lxRecents,paginationMode:"button",hasMoreItems:${chats.keys}.length>__lxRecents||(${source(recentMore)}),
    isLoadingMore:__lxLoading||${source(cloud)}.isFetchingNextConversationPage,
    onLoadMore:async()=>{
      if(__lxLoading)return;
      const loaded=${chats.keys}.length,next=Math.min(__lxRecents,loaded)+__lxPageSize;
      __lxSetRecents(next);
      if(next<=loaded)return;
      __lxSetLoading(true);
      try {
        await Promise.all([__lxFill(${reader},${scope},next,__lxVisible,()=>false),
          ${hasCloud}?${fetchCloud}(next-loaded):void 0]);
      } finally { __lxSetLoading(false); }
    }`;
  append(chats.list, unread ? `...(${unread}?{}:{${recentProps}})` : recentProps);

  // 键盘导航与项目内容的延迟显示都必须使用同一页边界。
  const layout = source(property(scopeDecl.id, "layout"));
  for (const [section, name, limit] of [[project, "projects", "__lxProjects"], [chats, "chats", "__lxRecents"]]) {
    // 新版导航函数在分区名之前接收一个上下文参数。
    const arg = one(calls.flatMap(({ arguments: args }) => args.slice(0, 2).flatMap((node, index) => {
      const keys = args[index + 1];
      const matches = source(keys) === section.keys ||
        (name === "chats" && member(keys, "chatKeys") && source(keys.object) === layout);
      return literal(node) === name && matches ? [keys] : [];
    })), `${name} navigation list`);
    const original = source(arg);
    let keys = `${section.keys}.slice(0,${limit})`;
    // 渲染键可以混入文件与页面，键盘导航仍只接收原生支持的会话键。
    if (original !== section.keys) keys += `.filter(key=>${original}.includes(key))`;
    replace(arg, name === "chats" && unread ? `${unread}?${original}:${keys}` : keys);
  }
  const deferred = calls.filter((call) => member(call.callee, "filter") && source(call.callee.object) === project.keys && source(call).includes("showAllProjects"));
  if (deferred.length) replace(one(deferred, "visible project selector"), `${project.keys}.slice(0,__lxProjects)`);

  let output = code;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) output = output.slice(0, start) + value + output.slice(end);
  acorn.parse(output, PARSE);
  return { code: output, status: "patched" };
}

function main() {
  const args = process.argv.slice(2);
  const platform = args.find((arg) => !arg.startsWith("--"));
  if (platform && platform !== "win") return;
  const dir = webviewAssetsDir("win");
  if (!platform && !fs.existsSync(dir)) return;
  const targets = [];
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const code = fs.readFileSync(file, "utf8");
    if (code.includes(RECENTS_LABEL) && code.includes("catalogPageScope:")) targets.push({ file, code });
  }
  const { file, code } = one(targets, "Windows sidebar bundle");
  const result = patchSidebarPagination(code);
  if (result.status === "patched" && !args.includes("--check")) fs.writeFileSync(file, result.code, "utf8");
  console.log(`  [ok] ${relPath(file)}: ${result.status}${args.includes("--check") ? " (dry-run)" : ""}`);
}

if (require.main === module) main();
module.exports = { patchSidebarPagination, fillRecentCatalog };
