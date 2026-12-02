/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Polyfills for the Gecko-only DOM properties used by the ported
 * TranslationsDocument. Content scripts run in an isolated world with their
 * own DOM prototype objects, so these definitions are invisible to the page.
 */

function define(proto, name, descriptor) {
  if (!Object.getOwnPropertyDescriptor(proto, name)) {
    Object.defineProperty(proto, name, { configurable: true, ...descriptor });
  }
}

/** Shadow root of an element, open or closed (Gecko: openOrClosedShadowRoot). */
export function openOrClosedShadowRoot(element) {
  try {
    return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot ?? null;
  } catch {
    return element.shadowRoot ?? null;
  }
}

const UNSAFE_ELEMENTS = "script, object, embed, iframe, frame, frameset, base, meta, link[rel=import]";
const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction", "xlink:href", "data", "srcdoc"]);

/**
 * URL parsers ignore ASCII whitespace and control characters inside the
 * scheme ("java\nscript:"), so strip them before checking it.
 */
export function isUnsafeUrl(value) {
  return /^(javascript|vbscript|data:text\/html)/i.test(value.replace(/[\u0000-\u0020]/g, ""));
}

/**
 * Gecko's DOMParser.parseFromSafeString parses and sanitizes (no scripts,
 * no event handlers). Equivalent here: parse into an inert document, then
 * drop executable elements, `on*` attributes and javascript: URLs. Translated
 * markup only ever comes from the page's own content via the engine.
 */
export function sanitizeDocument(doc) {
  for (const el of doc.querySelectorAll(UNSAFE_ELEMENTS)) {
    el.remove();
  }
  for (const el of doc.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRIBUTES.has(name) && isUnsafeUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return doc;
}

export function installDomPolyfills() {
  define(DOMParser.prototype, "parseFromSafeString", {
    writable: true,
    value(markup, type) {
      return sanitizeDocument(this.parseFromString(markup, type));
    },
  });

  // Gecko: Node.documentGlobal is the node's window.
  define(Node.prototype, "documentGlobal", {
    get() {
      return this.ownerDocument?.defaultView ?? this.defaultView ?? null;
    },
  });

  define(Element.prototype, "openOrClosedShadowRoot", {
    get() {
      return openOrClosedShadowRoot(this);
    },
  });

  // Chrome does not expose user-agent shadow roots through
  // chrome.dom.openOrClosedShadowRoot, so no root is a UA widget.
  define(ShadowRoot.prototype, "isUAWidget", { value: () => false, writable: true });

  define(Node.prototype, "containingShadowRoot", {
    get() {
      const root = this.getRootNode?.();
      return root instanceof ShadowRoot ? root : null;
    },
  });

  // Gecko: parent in the flattened tree (slots and shadow hosts resolved).
  define(Node.prototype, "flattenedTreeParentNode", {
    get() {
      const slot = this.assignedSlot ?? null;
      if (slot) {
        return slot;
      }
      const parent = this.parentNode;
      if (!parent) {
        return null;
      }
      if (parent instanceof ShadowRoot) {
        return parent.host;
      }
      if (parent.nodeType === Node.ELEMENT_NODE && openOrClosedShadowRoot(parent)) {
        // A light-DOM child of a shadow host that is not slotted is not rendered.
        return null;
      }
      return parent;
    },
  });
}
