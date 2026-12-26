// Regression tests for the shared field state and underline renderers.
// No browser package is required: DOM range endpoints and delayed messages are
// represented by small deterministic fakes.

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const contentPath = path.join(__dirname, "..", "extension", "content", "content.js");
const cssPath = path.join(__dirname, "..", "extension", "content", "content.css");
const manifestPath = path.join(__dirname, "..", "extension", "manifest.json");
const source = fs.readFileSync(contentPath, "utf8");
const css = fs.readFileSync(cssPath, "utf8");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

function functionSource(name) {
  const markers = [`  function ${name}(`, `  async function ${name}(`];
  const marker = markers.find(candidate => source.includes(candidate));
  const start = marker ? source.indexOf(marker) : -1;
  assert(start >= 0, `function ${name} exists`);
  const nextSync = source.indexOf("\n  function ", start + marker.length);
  const nextAsync = source.indexOf("\n  async function ", start + marker.length);
  const section = source.indexOf("\n  // =========================================================================", start + marker.length);
  const candidates = [nextSync, nextAsync, section].filter(index => index >= 0);
  const end = candidates.length ? Math.min(...candidates) : source.lastIndexOf("\n})();");
  return source.slice(start + 2, end).trim();
}

function compile(name, dependencies = {}) {
  const names = Object.keys(dependencies);
  const values = Object.values(dependencies);
  return Function(...names, `return (${functionSource(name)}\n);`)(...values);
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function main() {
  const fakeDocument = {
    createTreeWalker(root) {
      let index = 0;
      return { nextNode: () => root.nodes[index++] || null };
    },
    createRange() {
      return {
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; }
      };
    }
  };
  const NodeFilter = { SHOW_TEXT: 4 };
  const StaticRange = class {
    constructor(points) { Object.assign(this, points); }
  };

  const buildTextIndex = compile("buildTextIndex", { document: fakeDocument, NodeFilter });
  const resolveTextPoint = compile("resolveTextPoint");
  const getTextOffset = compile("getTextOffset");
  const getRangeForOffsets = compile("getRangeForOffsets", {
    document: fakeDocument,
    StaticRange,
    buildTextIndex,
    resolveTextPoint
  });

  const first = { nodeType: 3, textContent: "ver" };
  const middle = { nodeType: 3, textContent: "st" };
  const last = { nodeType: 3, textContent: "ee" };
  const root = { childNodes: [first, middle, last] };
  const index = buildTextIndex(root);

  assert.strictEqual(index.text, "verstee", "split text nodes form one canonical field string");
  assert.deepStrictEqual(resolveTextPoint(index, 3, true), { node: middle, offset: 0 }, "start boundary uses following node");
  assert.deepStrictEqual(resolveTextPoint(index, 3, false), { node: first, offset: 3 }, "end boundary uses preceding node");
  assert.strictEqual(getTextOffset(index, last, 1), 6, "node-local caret maps to global offset");

  const liveRange = getRangeForOffsets(root, 0, 7, index, false);
  assert.strictEqual(liveRange.startContainer, first, "range starts in first formatted node");
  assert.strictEqual(liveRange.startOffset, 0);
  assert.strictEqual(liveRange.endContainer, last, "range ends in last formatted node");
  assert.strictEqual(liveRange.endOffset, 2);

  const staticRange = getRangeForOffsets(root, 2, 6, index, true);
  assert(staticRange instanceof StaticRange, "highlight renderer creates StaticRange snapshots");
  assert.strictEqual(staticRange.startContainer, first);
  assert.strictEqual(staticRange.startOffset, 2);
  assert.strictEqual(staticRange.endContainer, last);
  assert.strictEqual(staticRange.endOffset, 1);

  const paragraphs = { childNodes: [
    { tagName: "P", childNodes: [{ nodeType: 3, textContent: "Hallo" }] },
    { tagName: "P", childNodes: [{ nodeType: 3, textContent: "verstee" }] }
  ] };
  const paragraphIndex = buildTextIndex(paragraphs);
  assert.strictEqual(paragraphIndex.text, "Hallo\nverstee\n", "paragraphs remain separate words");
  assert.strictEqual(getRangeForOffsets(paragraphs, 6, 13, paragraphIndex).endOffset, 7);
  assert.strictEqual(buildTextIndex({ childNodes: [first, { tagName: "BR" }, last] }).text,
    "ver\nee", "explicit line breaks remain word boundaries");

  const isTextInput = compile("isTextInput");
  assert.strictEqual(isTextInput({ tagName: "INPUT", type: "search", disabled: false, readOnly: false }), true,
    "normal search inputs use the input renderer");
  assert.strictEqual(isTextInput({ tagName: "TEXTAREA", disabled: false, readOnly: false }), true,
    "textareas use the input renderer");
  assert.strictEqual(isTextInput({ tagName: "INPUT", type: "password", disabled: false, readOnly: false }), false,
    "password fields remain excluded");

  const fieldKind = compile("fieldKind", { isTextInput });
  const findReplacementField = compile("findReplacementField", {
    fieldKind,
    getTargetContainer: () => null,
    getDeepActiveElement: () => null,
    readFieldText: field => field.value || field.textContent || ""
  });
  const removedSearch = { tagName: "INPUT", type: "search", disabled: false, readOnly: false, isConnected: false };
  const newSearch = { tagName: "INPUT", type: "search", disabled: false, readOnly: false, isConnected: true, value: "verstee" };
  assert.strictEqual(findReplacementField(removedSearch, { lastText: "verstee" }, [newSearch]), newSearch,
    "a replaced search field is matched by field kind and canonical text");

  const body = { parentNode: null };
  const editorArea = { parentNode: body };
  const chatMessages = { parentNode: body };
  const popupField = { parentNode: editorArea, isConnected: true };
  const fakeWindow = {};
  const layoutDocument = { documentElement: { parentNode: null }, body };
  const composedContains = compile("composedContains");
  const scrollMovesMenuAnchor = compile("scrollMovesMenuAnchor", {
    window: fakeWindow,
    document: layoutDocument,
    activeMenuField: popupField,
    composedContains
  });
  assert.strictEqual(scrollMovesMenuAnchor({ type: "scroll", target: chatMessages }), false,
    "an unrelated Twitch message-list scroll keeps the popup open");
  assert.strictEqual(scrollMovesMenuAnchor({ type: "scroll", target: editorArea }), true,
    "scrolling an ancestor of the input closes the now-misaligned popup");
  assert.strictEqual(scrollMovesMenuAnchor({ type: "resize", target: fakeWindow }), true);

  const errorStillMatches = compile("errorStillMatches");
  assert.strictEqual(errorStillMatches("ein verstee wort", { word: "verstee", start: 4, end: 11 }), true);
  assert.strictEqual(errorStillMatches("ein versteeX wort", { word: "verstee", start: 4, end: 11 }), false,
    "an offset that became part of another word is rejected");

  const replacementMeta = { errors: [], lastText: "verstee" };
  const removedMeta = { errors: [{ word: "verstee", start: 0, end: 7 }], lastText: "verstee", detachedSince: 0 };
  let replacementRendered = 0;
  let replacementScanned = 0;
  const recoverDetachedField = compile("recoverDetachedField", {
    findReplacementField,
    collectReplacementFields: () => [newSearch],
    readFieldText: field => field.value || "",
    errorStillMatches,
    retireField: () => {},
    getInputMeta: () => replacementMeta,
    renderField: () => { replacementRendered++; },
    ensureStateWatch: () => {},
    scheduleScan: () => { replacementScanned++; },
    pendingDetachedFields: new Set(),
    activeMenuField: null,
    closeMenu: () => {},
    Date
  });
  recoverDetachedField(removedSearch, removedMeta);
  assert.deepStrictEqual(replacementMeta.errors, removedMeta.errors,
    "valid offsets move atomically to an equivalent replacement root");
  assert.strictEqual(replacementRendered, 1);
  assert.strictEqual(replacementScanned, 1, "replacement is immediately revalidated");

  let inputRenders = 0;
  let editableRenders = 0;
  const invalidateFieldText = compile("invalidateFieldText", {
    getContextSentences: compile("getContextSentences"),
    errorStillMatches,
    suggestionContextKey: compile("suggestionContextKey"),
    isTextInput: el => el.kind === "input",
    syncOverlay: () => { inputRenders++; },
    rebuildHighlights: () => { editableRenders++; }
  });
  const inputMeta = { revision: 4, lastText: "verstee", errors: [{ word: "verstee", start: 0, end: 7 }] };
  assert.strictEqual(invalidateFieldText({ kind: "input" }, inputMeta, "verstehe"), true);
  assert.strictEqual(inputMeta.revision, 5, "a changed value advances the field revision");
  assert.deepStrictEqual(inputMeta.errors, [], "all offsets are invalidated atomically");
  assert.strictEqual(inputRenders, 1);
  assert.strictEqual(invalidateFieldText({ kind: "input" }, inputMeta, "verstehe"), false,
    "unchanged value does not redraw");
  invalidateFieldText({ kind: "editable" }, { revision: 0, lastText: "a", errors: [1] }, "b");
  assert.strictEqual(editableRenders, 1);

  const retained = { revision: 0, lastText: "verstee gut", errors: [{ word: "verstee", start: 0, end: 7 }] };
  invalidateFieldText({ kind: "input" }, retained, "verstee gutes Buch");
  assert.strictEqual(retained.errors.length, 1, "editing another word preserves the underline");
  invalidateFieldText({ kind: "input" }, retained, "ein verstee gutes Buch");
  assert.strictEqual(retained.errors[0].start, 4, "an intact suffix keeps its exact text offset after insertion");
  invalidateFieldText({ kind: "input" }, retained, "ein versteeX gutes Buch");
  assert.strictEqual(retained.errors.length, 0, "extending the marked word invalidates that underline");

  const isSourceCode = compile("isSourceCode");
  const userscript = "// ==UserScript==\n// @name Test\n// ==/UserScript==\nconst a = 1;";
  const prose = "Gestern waren wir in Hamburg.\n- Milch kaufen;\n- Brot und Käse\nBis bald!\n".repeat(5);
  assert.strictEqual(isSourceCode({}, userscript), true, "userscripts are recognised as source code");
  assert.strictEqual(isSourceCode({}, "a {\n  color: red;\n}\n".repeat(5)), true, "code without a header is recognised");
  assert.strictEqual(isSourceCode({}, prose), false, "German prose and lists are still checked");

  const pending = [];
  const browser = {
    runtime: {
      sendMessage() {
        const item = deferred();
        pending.push(item);
        return item.promise;
      }
    }
  };
  let rendered = 0;
  const asyncMeta = {
    revision: 0,
    spellingRequest: 0,
    errors: [],
    lastText: "verstee"
  };
  const field = { isConnected: true, value: "verstee" };
  const scanField = compile("scanField", {
    isSourceCode,
    suggestionContextKey: compile("suggestionContextKey"),
    sameError: compile("sameError"),
    prepareFieldSuggestions: () => {},
    getInputMeta: () => asyncMeta,
    readFieldText: el => el.value,
    browser,
    errorStillMatches,
    renderField: () => { rendered++; }
  });

  const staleScan = scanField(field);
  field.value = "verstehe";
  asyncMeta.revision++;
  pending.shift().resolve({ errors: [{ word: "verstee", start: 0, end: 7 }] });
  await staleScan;
  assert.deepStrictEqual(asyncMeta.errors, [], "response from an older field revision is discarded");
  assert.strictEqual(rendered, 0, "stale response never reaches a renderer");

  field.value = "verstee";
  asyncMeta.revision++;
  asyncMeta.lastText = field.value;
  const olderSameTextScan = scanField(field);
  const newestSameTextScan = scanField(field);
  const older = pending.shift();
  const newest = pending.shift();
  newest.resolve({ errors: [{ word: "verstee", start: 0, end: 7, suggestion: "verstehe" }] });
  await newestSameTextScan;
  older.resolve({ errors: [] });
  await olderSameTextScan;
  assert.strictEqual(asyncMeta.errors.length, 1, "older same-text request cannot overwrite the newest result");
  assert.strictEqual(rendered, 1);

  const cancelledScan = scanField(field);
  pending.shift().resolve({ errors: [], cancelled: true });
  await cancelledScan;
  assert.strictEqual(asyncMeta.errors.length, 1, "a cancelled check does not clear existing underlines");
  field.value = userscript;
  await scanField(field);
  assert.strictEqual(pending.length, 0, "source code is never sent to the spellchecker");
  assert.strictEqual(asyncMeta.errors.length, 0);

  const suggestionContextKey = compile("suggestionContextKey");
  const suggestionRequests = [];
  const preparedMeta = { revision: 0, errors: [{ word: "guttes", start: 12, end: 18, kind: "spelling" }] };
  const preparedField = { isConnected: true, value: "Das ist ein guttes Buch." };
  const prepareFieldSuggestions = compile("prepareFieldSuggestions", {
    getFieldCaretOffset: (el, fallback) => el.selectionStart ?? fallback,
    readFieldText: el => el.value, suggestionContextKey, sameError: compile("sameError"),
    browser: {runtime:{sendMessage(req) { const item = deferred(); suggestionRequests.push({req,...item}); return item.promise; }}}
  });
  const preparation = prepareFieldSuggestions(preparedField, preparedMeta);
  preparedField.value = "Das ist ein guttes Bild.";
  preparedMeta.revision++;
  suggestionRequests[0].resolve({ suggestions: ["STALE"] });
  await Promise.resolve();
  assert.strictEqual(suggestionRequests.length, 2, "a changed sentence gets a fresh preparation");
  suggestionRequests[1].resolve({ suggestions: ["gutes"] });
  await preparation;
  assert.deepStrictEqual(preparedMeta.errors[0].quickSuggestions, ["gutes"], "a stale model response cannot become the popup result");
  assert.strictEqual(preparedMeta.errors[0].preparedContext, suggestionContextKey(preparedField.value, preparedMeta.errors[0]));

  const priorityMeta = { revision: 0, errors: [
    { word: "verstee", start: 0, end: 7, kind: "spelling" },
    { word: "guttes", start: 12, end: 18, kind: "spelling" }
  ] };
  const priorityField = { isConnected: true, value: "verstee ein guttes Buch", selectionStart: 18 };
  const prioritized = prepareFieldSuggestions(priorityField, priorityMeta);
  assert.strictEqual(suggestionRequests[2].req.word, "guttes", "preparation starts at the cursor rather than the text beginning");
  priorityField.isConnected = false;
  suggestionRequests[2].resolve({ suggestions: ["gutes"] });
  await prioritized;

  const contextMeta = { revision: 0, errors: [], contextSentences: new Map() };
  const contextField = { isConnected: true, value: "Das ist gut. Du seit hier.", selectionStart: 25 };
  const checkedSentences = [];
  const scanContextField = compile("scanContextField", {
    isSourceCode,
    getInputMeta: () => contextMeta, readFieldText: el => el.value,
    getContextSentences: compile("getContextSentences"), sentenceDistance: compile("sentenceDistance"),
    getFieldCaretOffset: el => el.selectionStart, errorStillMatches, renderField: () => {},
    browser: {runtime:{sendMessage: async req => {
      checkedSentences.push(req.text);
      const start = req.text.indexOf("seit");
      return {errors: start < 0 ? [] : [{word:"seit",start,end:start+4,kind:"context",suggestion:"seid"}]};
    }}}
  });
  await scanContextField(contextField);
  assert.deepStrictEqual(checkedSentences, [" Du seit hier.", "Das ist gut."], "context checking starts in the current sentence");
  assert.strictEqual(contextMeta.errors[0].start, 16, "sentence-local context errors map back to field offsets");
  await scanContextField(contextField);
  assert.strictEqual(checkedSentences.length, 2, "unchanged sentences require no repeated context requests");
  contextField.value = "Das ist wirklich gut. Du seit hier.";
  contextMeta.revision++;
  await scanContextField(contextField);
  assert.deepStrictEqual(checkedSentences.slice(2), ["Das ist wirklich gut."], "only the changed sentence is checked again");
  assert.strictEqual(contextMeta.errors[0].start, 25, "cached errors follow shifted unchanged sentences");

  assert(!source.includes("function adjustErrors"), "fragile single-edit offset shifting was removed");
  assert(!source.includes("scheduleDomSync"), "global DOM-driven redraw loop was removed");
  assert(!source.includes("overlayMutationObserver"), "overlay mutations cannot request another overlay redraw");
  assert(!source.includes("lifecycleObserver"), "field replacement does not require a document-wide mutation observer");
  assert(source.includes("recoverDetachedField(el, meta)"),
    "the bounded state watcher recovers a detached field generically");
  assert(source.includes('meta.editableObserver.observe(ce, { childList: true, characterData: true, subtree: true })'),
    "rich editor changes are observed only inside their field");
  assert(source.includes('document.addEventListener("compositionstart"') && source.includes('document.addEventListener("compositionend"'),
    "IME composition has an explicit lifecycle");
  assert(source.includes("getDeepActiveElement") && source.includes("shadowRoot?.activeElement"),
    "open shadow-root fields participate in active-field tracking");
  assert(source.includes("meta.renderedOverlayKey"), "input mirror DOM is rebuilt only when text/errors change");
  assert(/\.sc-mirror-overlay\s*\{[\s\S]*position:\s*fixed\s*!important[\s\S]*pointer-events:\s*none\s*!important/.test(css),
    "search/input overlay is viewport-aligned and click-through");
  assert(manifest.content_scripts.some(entry => entry.all_frames === true), "the content controller runs in frames");

  console.log("PASS: unified underline state, split ranges, search inputs, races, IME, shadow roots and frames");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
