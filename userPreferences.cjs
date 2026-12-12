/**
 * Tray/desktop preference storage (shared localStorage keys with the React app).
 * Ported from legacy app/scripts/userPreferences.js
 */
'use strict';

const PREFERENCE_KEYS = ['autoLaunch', 'autoUpdate', 'autoUpdateFW', 'closeToTray'];

function getBoolean(value) {
  return value !== 'false' && !!value;
}

function getBooleanString(value) {
  return value ? 'true' : 'false';
}

function defaultForKey(_key) {
  return true;
}

function usable(storage) {
  return !!storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function';
}

/**
 * The page's localStorage, or null when there is none.
 *
 * The desktop shell files are loaded with require() and run in NW.js's Node
 * context. From Node 25 (NW.js 0.106) Node has a `localStorage` global of its
 * own, so a bare `localStorage` here is no longer the browser's: values the
 * shell wrote never reached the React app, and an autostart launch that
 * should stay in the tray opened its window. Take the storage from the window
 * so the shell and the page always share one.
 */
function pageStorage() {
  try {
    if (typeof nw !== 'undefined') {
      const win = nw.Window.get();
      const storage = win && win.window && win.window.localStorage;
      if (usable(storage)) return storage;
    }
  } catch {
    // no window yet
  }
  try {
    if (typeof localStorage !== 'undefined' && usable(localStorage)) return localStorage;
  } catch {
    // ignore
  }
  return null;
}

function readPreference(key) {
  const storage = pageStorage();
  if (!storage) return defaultForKey(key);
  const value = storage.getItem(key);
  if (value === null) return defaultForKey(key);
  return getBoolean(value);
}

function writePreference(key, value) {
  const storage = pageStorage();
  if (!storage) return;
  storage.setItem(key, getBooleanString(getBoolean(value)));
}

class UserPreferences {
  constructor() {
    for (const key of PREFERENCE_KEYS) {
      this[`_${key}`] = readPreference(key);
    }
  }

  get autoLaunch() {
    return this._autoLaunch;
  }
  set autoLaunch(value) {
    this._autoLaunch = getBoolean(value);
    writePreference('autoLaunch', this._autoLaunch);
  }

  get autoUpdate() {
    this._autoUpdate = readPreference('autoUpdate');
    return this._autoUpdate;
  }
  set autoUpdate(value) {
    this._autoUpdate = getBoolean(value);
    writePreference('autoUpdate', this._autoUpdate);
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new Event('onlykey-autoUpdate-changed'));
      }
    } catch {
      /* ignore */
    }
  }

  get autoUpdateFW() {
    this._autoUpdateFW = readPreference('autoUpdateFW');
    return this._autoUpdateFW;
  }
  set autoUpdateFW(value) {
    this._autoUpdateFW = getBoolean(value);
    writePreference('autoUpdateFW', this._autoUpdateFW);
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new Event('onlykey-autoUpdateFW-changed'));
      }
    } catch {
      /* ignore */
    }
  }

  get closeToTray() {
    this._closeToTray = readPreference('closeToTray');
    return this._closeToTray;
  }
  set closeToTray(value) {
    this._closeToTray = getBoolean(value);
    writePreference('closeToTray', this._closeToTray);
  }
}

module.exports = new UserPreferences();
module.exports.pageStorage = pageStorage;