// Look and layout settings backed by JSON on Windows, validated against the
// canonical GSettings schema XML in the repository so Windows and Linux always
// accept the exact same keys, defaults, ranges, and choices.

import fs from 'node:fs';
import path from 'node:path';

import {MIN_GEOMETRY_HEIGHT, MIN_GEOMETRY_WIDTH, clampGeometry} from '../../shared/overlay-geometry.js';
import {VALUE_CHECKS, brokenRules, crossKeyProblem} from '../../shared/settings-rules.js';

const BOX_KEYS = ['cx', 'cy', 'width', 'height'];
const BOX_TYPE = 'a{sd}';

const SCALAR_TYPES = {
    b: {check: value => typeof value === 'boolean', want: 'true or false'},
    d: {check: value => typeof value === 'number' && Number.isFinite(value), want: 'a number'},
    i: {check: value => typeof value === 'number' && Number.isInteger(value), want: 'a whole number'},
    s: {check: value => typeof value === 'string', want: 'text'},
};

export class SettingsError extends Error {}

export function isSettingsError(error) {
    return error instanceof SettingsError;
}

function unescapeXml(text) {
    return text
        .replace(/&lt;/gu, '<')
        .replace(/&gt;/gu, '>')
        .replace(/&quot;/gu, '"')
        .replace(/&apos;/gu, "'")
        .replace(/&amp;/gu, '&');
}

function parseGVariantLiteral(type, raw) {
    const trimmed = raw.trim();
    if (type === 'b') {
        if (trimmed === 'true')
            return true;
        if (trimmed === 'false')
            return false;
        throw new Error(`Invalid boolean default in schema: ${raw}`);
    }
    if (type === 'i') {
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isInteger(parsed))
            throw new Error(`Invalid integer default in schema: ${raw}`);
        return parsed;
    }
    if (type === 'd') {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed))
            throw new Error(`Invalid double default in schema: ${raw}`);
        return parsed;
    }
    if (type === 's') {
        if (trimmed.length >= 2 && ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))))
            return unescapeXml(trimmed.slice(1, -1));
        throw new Error(`Invalid string default in schema: ${raw}`);
    }
    if (type === BOX_TYPE) {
        const jsonLike = trimmed.replace(/'/gu, '"');
        const obj = JSON.parse(jsonLike);
        for (const key of BOX_KEYS) {
            if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key]))
                throw new Error(`Invalid box default in schema: ${raw}`);
        }
        return clampGeometry(obj);
    }
    throw new Error(`Unsupported schema type "${type}"`);
}

export function parseGSchemaXml(xmlPath) {
    const xml = fs.readFileSync(xmlPath, 'utf8');
    const keys = {};
    const keyRegex = /<key\s+name="([^"]+)"\s+type="([^"]+)">([\s\S]*?)<\/key>/gu;
    for (const match of xml.matchAll(keyRegex)) {
        const [, name, type, body] = match;
        const defaultMatch = /<default>([\s\S]*?)<\/default>/u.exec(body);
        if (!defaultMatch)
            throw new Error(`${xmlPath}: key "${name}" has no <default>`);
        const entry = {
            type,
            writable: type in SCALAR_TYPES || type === BOX_TYPE,
            default: parseGVariantLiteral(type, defaultMatch[1]),
        };
        const rangeMatch = /<range\s+min="([^"]+)"\s+max="([^"]+)"\s*\/>/u.exec(body);
        if (rangeMatch) {
            entry.min = Number(rangeMatch[1]);
            entry.max = Number(rangeMatch[2]);
        }
        const choicesMatch = /<choices>([\s\S]*?)<\/choices>/u.exec(body);
        if (choicesMatch) {
            entry.choices = [...choicesMatch[1].matchAll(/<choice\s+value="([^"]+)"\s*\/>/gu)].map(m => unescapeXml(m[1]));
        }
        keys[name] = entry;
    }
    const sorted = {};
    for (const name of Object.keys(keys).sort())
        sorted[name] = keys[name];
    if (!Object.keys(sorted).length)
        throw new Error(`${xmlPath}: no schema keys found`);
    return sorted;
}

function validateBox(name, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new SettingsError(`${name} must be an object with cx, cy, width and height`);
    const keys = Object.keys(value);
    if (keys.length !== BOX_KEYS.length || BOX_KEYS.some(key => !Object.hasOwn(value, key)))
        throw new SettingsError(`${name} must hold exactly cx, cy, width and height`);
    for (const key of BOX_KEYS) {
        if (typeof value[key] !== 'number' || !Number.isFinite(value[key]))
            throw new SettingsError(`${name}.${key} must be a finite number`);
    }
    if (value.width < MIN_GEOMETRY_WIDTH || value.width > 1)
        throw new SettingsError(`${name}.width must be from ${MIN_GEOMETRY_WIDTH} to 1`);
    if (value.height < MIN_GEOMETRY_HEIGHT || value.height > 1)
        throw new SettingsError(`${name}.height must be from ${MIN_GEOMETRY_HEIGHT} to 1`);
    if (value.cx < 0 || value.cx > 1 || value.cy < 0 || value.cy > 1)
        throw new SettingsError(`${name} center (cx, cy) must be from 0 to 1`);
    return clampGeometry(value);
}

function cloneValue(value) {
    return value && typeof value === 'object' ? {...value} : value;
}

export class WindowsSettingsStore {
    /**
     * @param {{schemaXmlPath: string, storagePath: string}} options
     */
    constructor({schemaXmlPath, storagePath}) {
        this._keys = parseGSchemaXml(schemaXmlPath);
        this._storagePath = storagePath;
        this._overrides = {};
        this._listeners = new Set();
        /** What loading set back to defaults, for the service to log: [{keys, reason}]. */
        this.startupRepairs = [];
        this._loadOverrides();
    }

    // A saved value this schema no longer accepts (a choice since removed)
    // reads as its default, as GSettings does on Linux, and so do the keys
    // of a rule the saved values break together; the file is rewritten so
    // each repair is made and logged once.
    _loadOverrides() {
        if (!fs.existsSync(this._storagePath))
            return;
        const raw = JSON.parse(fs.readFileSync(this._storagePath, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new Error(`${this._storagePath} must contain a JSON object`);
        for (const [name, value] of Object.entries(raw)) {
            if (!(name in this._keys))
                continue;
            try {
                this._overrides[name] = this._validate(name, value);
            } catch (error) {
                if (!(error instanceof SettingsError))
                    throw error;
                this.startupRepairs.push({keys: [name], reason: error.message});
            }
        }
        for (const rule of brokenRules(this.values())) {
            for (const name of rule.keys)
                delete this._overrides[name];
            this.startupRepairs.push({keys: rule.keys, reason: rule.problem});
        }
        if (this.startupRepairs.length)
            this._commit({...this._overrides});
    }

    /**
     * Saves the candidate overrides, then makes them the live ones: a write
     * that fails changes nothing a later read could see (Codex audit 264).
     */
    _commit(candidate) {
        fs.mkdirSync(path.dirname(this._storagePath), {recursive: true, mode: 0o700});
        const tmp = `${this._storagePath}.${process.pid}.${Date.now()}.tmp`;
        try {
            fs.writeFileSync(tmp, `${JSON.stringify(candidate, null, 2)}\n`, {encoding: 'utf8', mode: 0o600});
            fs.renameSync(tmp, this._storagePath);
        } catch (error) {
            fs.rmSync(tmp, {force: true});
            throw error;
        }
        this._overrides = candidate;
    }

    describe() {
        return this._keys;
    }

    values() {
        const result = {};
        for (const name of Object.keys(this._keys))
            result[name] = cloneValue(Object.hasOwn(this._overrides, name) ? this._overrides[name] : this._keys[name].default);
        return result;
    }

    get(name) {
        if (!(name in this._keys))
            throw new Error(`no setting named ${name}`);
        return cloneValue(Object.hasOwn(this._overrides, name) ? this._overrides[name] : this._keys[name].default);
    }

    set(changes) {
        if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length)
            throw new SettingsError('changes must be an object naming at least one setting');
        const validated = Object.entries(changes).map(([name, value]) => [name, this._validate(name, value)]);
        const after = {...this.values(), ...Object.fromEntries(validated)};
        const problem = crossKeyProblem(after, Object.keys(changes));
        if (problem)
            throw new SettingsError(problem);
        const candidate = {...this._overrides};
        const changedNames = [];
        for (const [name, value] of validated) {
            candidate[name] = value;
            if (JSON.stringify(this.get(name)) !== JSON.stringify(value))
                changedNames.push(name);
        }
        this._commit(candidate);
        for (const name of changedNames)
            this._notify(name);
    }

    reset(names) {
        if (!Array.isArray(names) || !names.length)
            throw new SettingsError('keys must list at least one setting');
        for (const name of names) {
            if (!(name in this._keys))
                throw new SettingsError(`there is no setting named ${JSON.stringify(name)}`);
        }
        const after = {...this.values(), ...Object.fromEntries(names.map(name => [name, this._keys[name].default]))};
        const problem = crossKeyProblem(after, names);
        if (problem)
            throw new SettingsError(`resetting ${names.join(', ')} would break a rule: ${problem}`);
        const candidate = {...this._overrides};
        const changedNames = [];
        for (const name of names) {
            if (Object.hasOwn(candidate, name)) {
                delete candidate[name];
                changedNames.push(name);
            }
        }
        this._commit(candidate);
        for (const name of changedNames)
            this._notify(name);
    }

    onChanged(callback) {
        this._listeners.add(callback);
        return () => this._listeners.delete(callback);
    }

    _notify(name) {
        for (const listener of this._listeners)
            listener(name);
    }

    _validate(name, value) {
        const key = this._keys[name];
        if (!key)
            throw new SettingsError(`there is no setting named ${JSON.stringify(name)}`);
        if (!key.writable)
            throw new SettingsError(`${name} cannot be edited from the settings page`);
        if (key.type === BOX_TYPE)
            return validateBox(name, value);
        const type = SCALAR_TYPES[key.type];
        if (!type.check(value))
            throw new SettingsError(`${name} must be ${type.want}`);
        if (key.choices && !key.choices.includes(value))
            throw new SettingsError(`${name} must be one of ${key.choices.join(', ')}`);
        if (typeof key.min === 'number' && typeof key.max === 'number' && (value < key.min || value > key.max))
            throw new SettingsError(`${name} must be from ${key.min} to ${key.max}`);
        const verdict = VALUE_CHECKS[name]?.(value) ?? true;
        if (verdict !== true)
            throw new SettingsError(`${name} must be ${verdict}`);
        return value;
    }
}
