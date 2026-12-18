#!/usr/bin/env node
/** 打包前修复项目标题始终采用手动顺序的问题；不绑定资源 hash 或压缩符号名。 */
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const { SRC_DIR, relPath, webviewAssetsDir } = require("./patch-util");

const MARKER = "lx-project-sort-v1";
const ID = "[A-Za-z_$][\\w$]*";
const textValue = (node) => node?.type === "Literal" ? node.value
  : node?.type === "TemplateLiteral" && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;
const member = (node, name) => node?.type === "MemberExpression" && !node.computed && node.property.name === name;
const property = (node, name) => node?.properties?.find((p) => p.key?.name === name);

function walk(node, visit, parent) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit, node));
    else if (value && typeof value.type === "string") walk(value, visit, node);
  }
}

// 26.1215 将项目行和手动顺序拆到独立投影中。只改最终布局，保留拖拽用的原始顺序。
function splitProjection(code) {
  const matches = [...code.matchAll(/function\(([\w$]+),\{sidebarMode:[^{}]+\}\)\{[^{}]*\{source:[^{}]+\}/g)]
    .map(m => acorn.parseExpressionAt(code, m.index, { ecmaVersion: "latest", sourceType: "module" }))
    .filter(fn => code.slice(fn.start, fn.end).includes("layoutProjectOrder:"));
  if (matches.length !== 1) throw new Error("Project sort: expected one split projection; upstream review required");
  const selector = matches[0], getter = selector.params[0].name;
  const body = code.slice(selector.start, selector.end);
  const unique = (pattern, input = body) => {
    const hits = [...input.matchAll(pattern)];
    if (hits.length !== 1) throw new Error(`Project sort: expected one ${pattern}; upstream review required`);
    return hits[0];
  };
  const [, prefs] = unique(/=([\w$]+\([\w$]+\.[\w$]+\))\.chatSortMode/g);
  const declarations = selector.body.body.flatMap(statement => statement.declarations ?? []);
  const layouts = declarations.map(d => d.init).filter(node => property(node, "chatSortMode") && property(node, "projectOrder"));
  const target = property(layouts[0], "projectEntries")?.value;
  const order = property(layouts[0], "projectOrder")?.value;
  const rows = target?.object?.name;
  const build = declarations.find(d => rows && d.id.name === rows)?.init;
  const [read, state, cloud] = build?.arguments?.map(arg => arg.name) ?? [];
  const orderName = property(declarations.find(d => d.init?.name === rows && property(d.id, "layoutProjectOrder"))?.id, "layoutProjectOrder")?.value.name;
  unique(/projectEntries:\[\.\.\.[\w$]+,\.\.\.[\w$]+\.filter\(([\w$]+)=>!\1\.pinned\)\],visibleCodexGroups:/g,
    build ? code.slice(build.start, build.end) : "");
  const [, localKey, cloudKey] = unique(/return null==[\w$]+\?([\w$]+\.[\w$]+)\([\w$]+\):([\w$]+\.[\w$]+)\([\w$]+\)/g);
  // 活动函数在前一个选择器内，按同一模块的索引读取，不能引用它的局部变量。
  const [, , , index, activity] = unique(/([\w$]+)=([\w$]+)\(([\w$]+\.[\w$]+)\)\.byKey[,;].{0,600}?recencyAt:([\w$]+\.[\w$]+)\(\2,[\w$]+,\1\),source:"codex"/g, code.slice(Math.max(0, selector.start - 3000), selector.start));
  if (!prefs.startsWith(getter + "(") || layouts.length !== 1 || !member(target, "projectEntries") ||
      !orderName || orderName !== order?.name || read !== getter || !state || !cloud ||
      !body.includes("linkedChatGptProjectIdByLocalProjectId:") || body.includes("__lx")) {
    throw new Error("Project sort: unknown split layout; upstream review required");
  }
  return applySort(code, target, order, prefs + ".projectSortMode",
    rows + ".projectEntries.slice()", "", state + ".projects.flatLayout", state + ".projects.linkedChatGptProjectIdByLocalProjectId",
    localKey, cloudKey, `${activity}(${getter},__lxThread,__lxIndex)`, rows + ".chatGptTargets", cloud + ".chatTargets",
    `const __lxIndex=${getter}(${index}).byKey;`);
}

function patchProjectSort(code) {
  if (code.includes(`/* ${MARKER}:`)) return { code, status: "already-patched" };
  if (code.includes("layoutProjectOrder:")) return splitProjection(code);
  const selectors = [];
  // 只解析侧栏选择器表达式，避免为整个十余 MB bundle 建立 AST。
  const selectorPattern = new RegExp(`\\(\\{sidebarMode:${ID},[^{}]*\\},\\{get:${ID}\\}\\)=>\\{`, "g");
  for (const match of code.matchAll(selectorPattern)) {
    const expression = acorn.parseExpressionAt(code, match.index, { ecmaVersion: "latest", sourceType: "module" });
    const selector = expression.type === "SequenceExpression" ? expression.expressions[0] : expression;
    if (selector.type === "ArrowFunctionExpression" && code.slice(selector.start, selector.end).includes(".projectGroups")) selectors.push(selector);
  }
  const candidates = [];
  for (const selector of selectors) {
    const nodes = [];
    walk(selector.body, (node, parent) => nodes.push({ node, parent }));
    const sorts = nodes.map(({ node }) => node).filter((node) => {
      if (node.type !== "CallExpression" || !member(node.callee, "sort")) return false;
      const outer = node.callee.object;
      const inner = outer?.callee?.object;
      const kind = inner?.arguments[0]?.body;
      return member(outer?.callee, "filter") && member(inner?.callee, "filter") &&
        outer.arguments[0]?.body?.operator === "!" && member(outer.arguments[0].body.argument, "pinned") &&
        kind?.operator === "===" && ((member(kind.left, "kind") && textValue(kind.right) === "project") ||
          (member(kind.right, "kind") && textValue(kind.left) === "project"));
    });
    const orderOptions = nodes.filter(({ node, parent }) => node.type === "Property" && node.key.name === "projectOrder" && property(parent, "pinnedSortMode"));
    if (sorts.length || orderOptions.length) candidates.push({ selector, nodes, sorts, orderOptions });
  }
  if (candidates.length !== 1) throw new Error(`Project sort: expected one sidebar selector, found ${candidates.length}; upstream review required`);
  const { selector, nodes, sorts, orderOptions } = candidates[0];
  if (sorts.length > 1 || orderOptions.length !== 1) throw new Error(`Project sort: found ${sorts.length} sorts and ${orderOptions.length} order options; upstream review required`);
  const sort = sorts[0], order = orderOptions[0].node;
  const source = (node) => code.slice(node.start, node.end);
  const getter = property(selector.params[1], "get").value.name;
  const preferences = nodes.map(({ node }) => node).filter((node) => member(node, "chatSortMode") && node.object.type === "CallExpression" && node.object.callee.name === getter);
  if (preferences.length !== 1) throw new Error("Project sort: cannot resolve sidebar preferences");
  const mode = `${source(preferences[0].object)}.projectSortMode`;
  const compare = sort?.arguments[0];
  const unranked = "(?:2\\*\\*53-1|Number\\.MAX_SAFE_INTEGER)";
  const manualComparator = new RegExp(`^\\((${ID}),(${ID})\\)=>\\((${ID})\\.get\\(\\1\\.key\\)\\?\\?${unranked}\\)-\\(\\3\\.get\\(\\2\\.key\\)\\?\\?${unranked}\\)$`);
  const manual = compare && source(compare).match(manualComparator);
  if (sort && !manual) {
    // 仅当两个环节都明确由模式控制时，才认可上游已有排序；未知改动不能静默放行。
    const conditional = order.value;
    if (conditional.type === "ConditionalExpression" && source(conditional.test) === `${mode}===\`manual\`` &&
        conditional.alternate.type === "ArrayExpression" && conditional.alternate.elements.length === 0 &&
        compare && source(compare).includes(mode) && /recencyAt|projectUpdatedAt/.test(source(compare))) {
      return { code, status: "upstream-managed" };
    }
    throw new Error("Project sort: unknown comparator; upstream review required");
  }
  if (order.value.type !== "Identifier") throw new Error("Project sort: unexpected final projectOrder; upstream review required");
  const binding = (name) => selector.body.body.flatMap(statement => statement.declarations ?? [])
    .find(declaration => declaration.id.name === name)?.init;
  let map, target = sort;
  if (manual) {
    const index = binding(manual[3]);
    map = index?.type === "NewExpression" && index.callee.name === "Map" ? index.arguments[0] : null;
  } else {
    // 26.1212 起布局直接拼接本地项目与未置顶云项目，手动顺序由 projectOrder 控制。
    const entries = property(orderOptions[0].parent, "projectEntries")?.value;
    const array = entries?.consequent;
    const [local, cloud] = array?.elements ?? [];
    const projectList = (id, origin) => {
      const call = id?.type === "Identifier" && binding(id.name);
      const row = call?.arguments?.[0]?.body;
      return member(call?.callee, "map") && textValue(property(row, "kind")?.value) === "project" &&
        textValue(property(row, "source")?.value) === origin;
    };
    const filter = cloud?.argument;
    const predicate = filter?.arguments?.[0]?.body;
    if (entries?.type !== "ConditionalExpression" || entries.alternate.type !== "ArrayExpression" ||
        entries.alternate.elements.length || array.type !== "ArrayExpression" || array.elements.length !== 2 ||
        local?.type !== "SpreadElement" || !projectList(local.argument, "codex") ||
        cloud?.type !== "SpreadElement" || !member(filter?.callee, "filter") ||
        !projectList(filter.callee.object, "chatgpt") || predicate?.operator !== "!" || !member(predicate.argument, "pinned")) {
      throw new Error("Project sort: unknown projectEntries layout; upstream review required");
    }
    target = array;
    // 取上游用于补齐手动顺序的项目键映射，排除构造项目行的其他 map。
    const maps = nodes.filter(({ node }) => node.type === "CallExpression" && member(node.callee, "map") &&
      member(node.callee.object, "projectGroups") && property(node.arguments[0]?.params?.[0], "projectId") &&
      node.arguments[0].body.body?.some(statement => statement.type === "ReturnStatement" && statement.argument?.type === "ConditionalExpression"));
    if (maps.length !== 1) throw new Error("Project sort: expected one project key mapping; upstream review required");
    map = maps[0].node;
  }
  const groups = member(map?.callee?.object, "projectGroups") ? map.callee.object.object : null;
  const mapper = map?.arguments[0];
  const linked = mapper?.body?.body?.find((node) => node.type === "VariableDeclaration")?.declarations[0]?.init;
  const returned = mapper?.body?.body?.find((node) => node.type === "ReturnStatement")?.argument;
  const key = manual ? returned?.elements?.[0] : returned;
  if (!groups || !member(linked?.callee, "get") || key?.type !== "ConditionalExpression" ||
      key.consequent.type !== "CallExpression" || key.alternate.type !== "CallExpression") {
    throw new Error("Project sort: cannot resolve local/linked project keys");
  }
  const localKey = `(${source(key.consequent.callee)})`, cloudKey = `(${source(key.alternate.callee)})`;
  const links = source(linked.callee.object);
  // 新版活动函数还接收选择器作用域中的会话索引；沿用原调用的上下文参数。
  const selectorBindings = new Set(selector.body.body.flatMap(({ declarations }) =>
    (declarations ?? []).map(({ id }) => id.name)));
  const recency = new Set(nodes.filter(({ node }) => node.type === "Property" && node.key.name === "recencyAt" &&
    node.value.type === "CallExpression" && node.value.arguments[0]?.name === getter &&
    node.value.arguments[1]?.type === "Identifier" &&
    node.value.arguments.slice(2).every((arg) => arg.type === "Identifier" && selectorBindings.has(arg.name)))
    .map(({ node: { value } }) => `(${source(value.callee)})(${[getter, "__lxThread", ...value.arguments.slice(2).map(source)].join(",")})`));
  const projects = new Set(nodes.filter(({ node }) => node.type === "CallExpression" && member(node.callee, "map") &&
    node.arguments[0]?.params?.[0]?.type === "ObjectPattern" && property(node.arguments[0].params[0], "isPinned") &&
    property(node.arguments[0].params[0], "project") && textValue(property(node.arguments[0].body, "kind")?.value) === "project")
    .map(({ node }) => source(node.callee.object)));
  // 原始数据也可能有 chatTargets，使用选择器实际迭代的过滤结果。
  const chats = new Set(nodes.filter(({ node }) => node.type === "CallExpression" && member(node.callee, "map") &&
    member(node.callee.object, "chatTargets")).map(({ node }) => source(node.callee.object)));
  if (recency.size !== 1 || projects.size !== 1 || chats.size !== 1) throw new Error("Project sort: cannot resolve activity sources");

  // 新增局部变量统一使用独立前缀，避免遮蔽上游可能缩短为 e/t 的符号。
  if (source(selector).includes("__lx")) throw new Error("Project sort: injected identifier collision");
  const list = source(sort ? sort.callee.object : target);
  // 新布局没有手动比较器，时间相同的项目沿用原数组的稳定顺序。
  const tieBreak = compare ? `||(${source(compare)})(__lxA,__lxB)` : "";
  return applySort(code, target, order.value, mode, list, tieBreak, source(groups), links, localKey, cloudKey,
    [...recency][0], [...projects][0], [...chats][0]);
}

function applySort(code, target, order, mode, list, tieBreak, groups, links, localKey, cloudKey, recency, projects, chats, setup = "") {
  const source = node => code.slice(node.start, node.end);
  const replacement = `/* ${MARKER}: 最近更新采用项目和会话最新活动；手动模式保留原顺序。 */(()=>{` +
    `if(${mode}===\`manual\`)return ${source(target)};${setup}` +
    `const __lxRecency=new Map(${groups}.projectGroups.map(__lxGroup=>{let __lxLinked=${links}.get(__lxGroup.projectId);return[__lxLinked==null?${localKey}(__lxGroup.projectId):${cloudKey}(__lxLinked),__lxGroup.threadKeys.reduce((__lxMax,__lxThread)=>Math.max(__lxMax,${recency}),Math.max(__lxGroup.projectUpdatedAt??0,__lxGroup.projectCreatedAt??0))]}));` +
    `${projects}.forEach(({project:__lxProject})=>{let __lxKey=${cloudKey}(__lxProject.gizmo.id),__lxTime=Date.parse(__lxProject.gizmo.updated_at??__lxProject.gizmo.created_at??\`\`);__lxRecency.set(__lxKey,Math.max(__lxRecency.get(__lxKey)??0,Number.isFinite(__lxTime)?__lxTime:0))});` +
    `${chats}.forEach(__lxChat=>{if(__lxChat.projectId!=null){let __lxKey=${cloudKey}(__lxChat.projectId);__lxRecency.set(__lxKey,Math.max(__lxRecency.get(__lxKey)??0,__lxChat.recencyAt??0))}});` +
    `return ${list}.sort((__lxA,__lxB)=>(__lxRecency.get(__lxB.key)??0)-(__lxRecency.get(__lxA.key)??0)${tieBreak})})()`;
  const edits = [{ start: target.start, end: target.end, value: replacement },
    { start: order.start, end: order.end, value: `${mode}===\`manual\`?${source(order)}:[]` }];
  let output = code;
  for (const edit of edits.sort((a, b) => b.start - a.start)) output = output.slice(0, edit.start) + edit.value + output.slice(edit.end);
  // 落盘前检查完整输出，防止局部匹配成功却破坏 bundle 语法。
  acorn.parse(output, { ecmaVersion: "latest", sourceType: "module" });
  return { code: output, status: "patched" };
}

function main() {
  const args = process.argv.slice(2);
  const platforms = ["mac-arm64", "mac-x64", "win"];
  const platform = args.find((arg) => platforms.includes(arg));
  const dirs = (platform ? [platform] : platforms).map(webviewAssetsDir).filter((dir) => fs.existsSync(dir));
  const legacy = path.join(SRC_DIR, "webview", "assets");
  if (!platform && dirs.length === 0 && fs.existsSync(legacy)) dirs.push(legacy);
  if (!dirs.length) throw new Error("Project sort: no webview assets found; run sync-upstream first");

  for (const dir of dirs) {
    const targets = [];
    // 上游可能把侧栏拆进 assets/async；按选择器语义筛选，资源名和 hash 每版都可变。
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      const file = path.join(entry.parentPath, entry.name);
      const code = fs.readFileSync(file, "utf8");
      if ((code.includes("({sidebarMode:") || code.includes("layoutProjectOrder:")) && code.includes(".projectGroups") &&
          code.includes("pinnedSortMode:") && code.includes("projectOrder:")) {
        targets.push({ file, code });
      }
    }
    if (targets.length !== 1) {
      throw new Error(`Project sort: expected one sidebar bundle in ${relPath(dir)}, found ${targets.length}; upstream review required`);
    }
    const [{ file, code }] = targets;
    const result = patchProjectSort(code);
    if (result.status === "patched" && !args.includes("--check")) fs.writeFileSync(file, result.code, "utf8");
    console.log(`  [ok] ${relPath(file)}: ${result.status}${args.includes("--check") ? " (dry-run)" : ""}`);
  }
}

if (require.main === module) main();
module.exports = { patchProjectSort };
