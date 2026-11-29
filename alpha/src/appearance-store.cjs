'use strict';
const fs = require('node:fs');

const defaults = Object.freeze({ shell: 'classic', ryokuTheme: 'dark', visualizer: true });
const fields = {
  shell: value => value === 'classic' || value === 'ryoku',
  ryokuTheme: value => value === 'dark' || value === 'light',
  visualizer: value => typeof value === 'boolean'
};

class AppearanceStore {
  constructor(file) {
    this.file = file;
    this.value = { ...defaults };
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [key, valid] of Object.entries(fields)) {
        if (valid(saved?.[key])) this.value[key] = saved[key];
      }
    } catch {}
  }

  set(key, value) {
    if (!Object.hasOwn(fields, key) || !fields[key](value)) throw Error('Invalid appearance preference');
    const next = { ...this.value, [key]: value };
    const temporary = this.file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(next));
    fs.renameSync(temporary, this.file);
    this.value = next;
    return next;
  }
}

module.exports = { AppearanceStore };
