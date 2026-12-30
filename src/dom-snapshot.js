'use strict';

// Builds an in-page expression producing the Chrome DOMSnapshot.captureSnapshot
// structure consumed by Cyclade's Retina extractor. Each captured node gets a
// synthetic backendNodeId (< 0x1000_0000, disjoint from Blood Browser's native
// ids) stored in globalThis.__cydNodes so the CDP proxy can resolve it back.
function makeSnapshotExpression(computedStyles) {
  const stylesList = Array.isArray(computedStyles) && computedStyles.length
    ? computedStyles
    : ['display', 'visibility', 'opacity', 'cursor', 'position', 'color', 'background-color'];

  const fn = function (COMPUTED_STYLES) {
    const win = window;
    const doc = document;
    const strings = [];
    const strMap = new Map();
    const S = (s) => {
      const v = typeof s === 'string' ? s : (s == null ? '' : String(s));
      let i = strMap.get(v);
      if (i === undefined) {
        i = strings.length;
        strings.push(v);
        strMap.set(v, i);
      }
      return i;
    };
    const EMPTY_STR = S('');

    if (!globalThis.__cydNodes) globalThis.__cydNodes = new Map();
    if (!globalThis.__cydNextBid) globalThis.__cydNextBid = 1;
    if (!globalThis.__cydFind) {
      globalThis.__cydFind = function (bid) {
        const m = globalThis.__cydNodes;
        const e = m && m.get(bid);
        return e ? e.n : null;
      };
    }
    const gen = (globalThis.__cydGen = (globalThis.__cydGen || 0) + 1);
    const bidStore = (node) => {
      let bid = globalThis.__cydNextBid++;
      if (bid >= 0x0fffffff) {
        globalThis.__cydNodes.clear();
        globalThis.__cydNextBid = 2;
        bid = 1;
      }
      globalThis.__cydNodes.set(bid, { n: node, g: gen });
      return bid;
    };

    const documents = [];
    const visitedDocs = new WeakSet();
    let totalNodes = 0;
    const MAX_TOTAL = 24000;

    const SKIP_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'TITLE', 'BASE', 'HEAD',
    ]);
    const CLICK_ROLES = new Set([
      'button', 'link', 'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox',
      'menuitemradio', 'option', 'tab', 'combobox', 'slider', 'spinbutton', 'treeitem', 'searchbox',
    ]);
    const CLICK_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);

    function rectOf(el, winRef) {
      try {
        const r = el.getBoundingClientRect();
        const x = (Number(r.left) || 0) + (Number(winRef.scrollX) || 0);
        const y = (Number(r.top) || 0) + (Number(winRef.scrollY) || 0);
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        return [
          Math.round(x * 100) / 100,
          Math.round(y * 100) / 100,
          Math.round(w * 100) / 100,
          Math.round(h * 100) / 100,
        ];
      } catch {
        return [0, 0, 0, 0];
      }
    }

    function buildDoc(docNode, frameWin, depth) {
      if (!docNode || visitedDocs.has(docNode) || depth > 3) return -1;
      visitedDocs.add(docNode);
      const docIdx = documents.length;
      documents.push(null); // reserve slot before recursing into same-origin iframes

      const parentIndex = [];
      const nodeType = [];
      const nodeName = [];
      const nodeValue = [];
      const backendNodeId = [];
      const attributes = [];

      const inputValueIdx = [], inputValueVal = [];
      const textValueIdx = [], textValueVal = [];
      const inputCheckedIdx = [];
      const optionSelectedIdx = [];
      const isClickableIdx = [];
      const contentDocIdx = [], contentDocVal = [];
      const shadowIdx = [], shadowVal = [];

      const lNodeIndex = [], lBounds = [], lStyles = [], lText = [];
      const styleCache = new Map();
      const stylesFor = (cs) => {
        const arr = new Array(COMPUTED_STYLES.length);
        for (let i = 0; i < COMPUTED_STYLES.length; i++) {
          let val = '';
          try { val = cs.getPropertyValue(COMPUTED_STYLES[i]); } catch { val = ''; }
          arr[i] = S(val);
        }
        const key = arr.join(',');
        const cached = styleCache.get(key);
        if (cached) return cached;
        styleCache.set(key, arr);
        return arr;
      };

      const cursorIdx = COMPUTED_STYLES.indexOf('cursor');

      const pushNode = (nt, name, value, parentNi, attrs, bid) => {
        const ni = parentIndex.length;
        parentIndex.push(parentNi);
        nodeType.push(nt);
        nodeName.push(S(name));
        nodeValue.push(S(value));
        backendNodeId.push(bid);
        attributes.push(attrs);
        return ni;
      };
      const emitLayout = (ni, bounds, styleArr, textIdx) => {
        lNodeIndex.push(ni);
        lBounds.push(bounds);
        lStyles.push(styleArr);
        lText.push(textIdx == null ? EMPTY_STR : textIdx);
      };

      const rootBid = bidStore(docNode);
      pushNode(9, '#document', '', -1, [], rootBid);
      let rootStyles;
      try {
        rootStyles = docNode.documentElement
          ? stylesFor(frameWin.getComputedStyle(docNode.documentElement))
          : new Array(COMPUTED_STYLES.length).fill(EMPTY_STR);
      } catch {
        rootStyles = new Array(COMPUTED_STYLES.length).fill(EMPTY_STR);
      }
      const vw = Math.max(1, Number(frameWin.innerWidth) || 1280);
      const vh = Math.max(1, Number(frameWin.innerHeight) || 800);
      emitLayout(0, [0, 0, vw, vh], rootStyles, EMPTY_STR);

      const boxByNi = new Map();
      const boxStylesByNi = new Map();

      const addPseudo = (hostEl, hostNi, pseudo, hostBounds, hostStyleArr, shadow) => {
        let content = '';
        let csP = null;
        try {
          csP = frameWin.getComputedStyle(hostEl, pseudo);
          content = csP ? csP.getPropertyValue('content') : '';
        } catch { return; }
        if (!content || content === 'none' || content === 'normal') return;
        let txt = content;
        if (txt.length >= 2 && ((txt[0] === '"' && txt[txt.length - 1] === '"') || (txt[0] === "'" && txt[txt.length - 1] === "'"))) {
          txt = txt.slice(1, -1);
        }
        txt = txt.replace(/\\(["'])/g, '$1').trim();
        if (!txt || txt.length > 48) return;
        const bid = bidStore(hostEl); // clicking pseudo resolves to its host element
        const ni = pushNode(1, pseudo, '', hostNi, [], bid);
        if (shadow) { shadowIdx.push(ni); shadowVal.push(S(shadow)); }
        isClickableIdx.push(ni);
        emitLayout(ni, hostBounds, hostStyleArr, S(txt));
      };

      // Work stack keeps DFS order deterministic (children pushed in reverse).
      const stack = [];
      const pushChildNodes = (parentNode, hostNi, shadow) => {
        const list = [];
        if (parentNode.shadowRoot) {
          for (let k = parentNode.shadowRoot.firstChild; k; k = k.nextSibling) {
            list.push({ node: k, shadow: 'open' });
          }
        }
        for (let k = parentNode.firstChild; k; k = k.nextSibling) list.push({ node: k, shadow });
        for (let i = list.length - 1; i >= 0; i--) stack.push({ node: list[i].node, shadow: list[i].shadow, parentNi: hostNi });
      };
      pushChildNodes(docNode, 0, '');

      while (stack.length && totalNodes <= MAX_TOTAL) {
        const job = stack.pop();
        const n = job.node;
        const shadow = job.shadow || '';
        const nt = n.nodeType;
        const pNi = job.parentNi;
        if (nt !== 1 && nt !== 3) continue;

        if (nt === 3) {
          const val = n.nodeValue || '';
          if (!val) continue;
          const bid = bidStore(n);
          const ni = pushNode(3, '#text', val, pNi, [], bid);
          totalNodes++;
          if (shadow) { shadowIdx.push(ni); shadowVal.push(S(shadow)); }
          emitLayout(ni, boxByNi.get(pNi) || [0, 0, 0, 0], boxStylesByNi.get(pNi) || rootStyles, S(val));
          continue;
        }

        const tag = n.tagName || '';
        if (!tag || SKIP_TAGS.has(tag)) continue;

        const bid = bidStore(n);
        const attrs = [];
        try {
          const an = n.attributes;
          if (an) for (let ai = 0; ai < an.length; ai++) attrs.push(S(an[ai].name), S(an[ai].value));
        } catch { /* ignore */ }

        const ni = pushNode(1, tag, '', pNi, attrs, bid);
        totalNodes++;

        let cs = null;
        let stArr = rootStyles;
        try { cs = frameWin.getComputedStyle(n); stArr = stylesFor(cs); } catch { /* ignore */ }
        if (shadow) { shadowIdx.push(ni); shadowVal.push(S(shadow)); }

        const disp = cs ? cs.getPropertyValue('display') : '';
        const rect = rectOf(n, frameWin);
        boxByNi.set(ni, rect);
        boxStylesByNi.set(ni, stArr);

        if (disp !== 'none' && disp !== 'contents') {
          emitLayout(ni, rect, stArr, EMPTY_STR);
          const cursor = cursorIdx >= 0 ? strings[stArr[cursorIdx]] : '';
          let role = '';
          try { role = n.getAttribute('role') || ''; } catch { /* ignore */ }
          const isLink = tag === 'A' && n.hasAttribute('href');
          const isCtl = tag === 'INPUT' ? n.type !== 'hidden' : CLICK_TAGS.has(tag);
          if (isLink || isCtl || CLICK_ROLES.has(role) || n.hasAttribute('onclick') || cursor === 'pointer') {
            isClickableIdx.push(ni);
          }
        }

        try {
          if (tag === 'INPUT') {
            const val = typeof n.value === 'string' ? n.value : '';
            if (val) { inputValueIdx.push(ni); inputValueVal.push(S(val)); }
            if (n.checked) inputCheckedIdx.push(ni);
          } else if (tag === 'TEXTAREA') {
            const val = typeof n.value === 'string' ? n.value : '';
            if (val) { textValueIdx.push(ni); textValueVal.push(S(val)); }
          } else if (tag === 'OPTION') {
            if (n.selected) optionSelectedIdx.push(ni);
          }
        } catch { /* ignore */ }

        if (disp !== 'none') {
          addPseudo(n, ni, '::before', rect, stArr, shadow);
          addPseudo(n, ni, '::after', rect, stArr, shadow);
        }

        if ((tag === 'IFRAME' || tag === 'FRAME') && depth < 3) {
          try {
            const cd = n.contentDocument;
            const cw = n.contentWindow;
            if (cd && cw && !visitedDocs.has(cd)) {
              const childIdx = buildDoc(cd, cw, depth + 1);
              if (childIdx >= 0 && childIdx !== docIdx) {
                contentDocIdx.push(ni);
                contentDocVal.push(childIdx);
              }
            }
          } catch { /* cross-origin or inaccessible */ }
        }

        pushChildNodes(n, ni, shadow);
      }

      documents[docIdx] = {
        documentURL: S(docNode.URL || (frameWin.location && frameWin.location.href) || ''),
        title: S(docNode.title || ''),
        baseURL: S(docNode.baseURI || ''),
        contentLanguage: S(docNode.contentLanguage || ''),
        encodingName: S(docNode.characterSet || 'UTF-8'),
        publicId: S((docNode.doctype && docNode.doctype.publicId) || ''),
        systemId: S((docNode.doctype && docNode.doctype.systemId) || ''),
        frameId: EMPTY_STR,
        scrollOffsetX: Number(frameWin.scrollX) || 0,
        scrollOffsetY: Number(frameWin.scrollY) || 0,
        contentWidth: Number(docNode.documentElement && docNode.documentElement.scrollWidth) || vw,
        contentHeight: Number(docNode.documentElement && docNode.documentElement.scrollHeight) || vh,
        nodes: {
          parentIndex,
          nodeType,
          nodeName,
          nodeValue,
          backendNodeId,
          attributes,
          inputValue: { index: inputValueIdx, value: inputValueVal },
          textValue: { index: textValueIdx, value: textValueVal },
          inputChecked: { index: inputCheckedIdx },
          optionSelected: { index: optionSelectedIdx },
          isClickable: { index: isClickableIdx },
          contentDocumentIndex: { index: contentDocIdx, value: contentDocVal },
          shadowRootType: { index: shadowIdx, value: shadowVal },
        },
        layout: { nodeIndex: lNodeIndex, bounds: lBounds, styles: lStyles, text: lText },
      };
      return docIdx;
    }

    buildDoc(doc, win, 0);

    try {
      if (globalThis.__cydNodes.size > 80000) {
        for (const [k, v] of globalThis.__cydNodes) {
          if (v.g < gen - 4) globalThis.__cydNodes.delete(k);
        }
      }
    } catch { /* ignore */ }

    return { strings, documents };
  };

  return '(' + fn.toString() + ')(' + JSON.stringify(stylesList) + ')';
}

module.exports = { makeSnapshotExpression };
