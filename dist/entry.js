import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

//#region node_modules/@deepseek-ai/cosmokit/lib/index.js
/** Return true when a value is `null` or `undefined`. */
function isNullable(value) {
	return value === null || value === void 0;
}
/** Return true for non-array object values. */
function isPlainObject(data) {
	return data && typeof data === "object" && !Array.isArray(data);
}
/** Filter object entries and return a new object. */
function filterKeys(object, filter) {
	return Object.fromEntries(Object.entries(object).filter(([key, value]) => filter(key, value)));
}
/** Map object values while preserving the original key set. */
function mapValues(object, transform) {
	return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, transform(value, key)]));
}
/** Pick selected keys from an object, optionally including `undefined` values. */
function pick(source, keys, forced) {
	if (!keys) return { ...source };
	const result = {};
	for (const key of keys) if (forced || source[key] !== void 0) result[key] = source[key];
	return result;
}
/** Define a non-enumerable writable property and return the object. */
function defineProperty(object, key, value) {
	return Object.defineProperty(object, key, {
		writable: true,
		value,
		enumerable: false
	});
}
/** Shared config references used by schema validators and plugin runtimes. */
const write = Symbol.for("cosmokit.volatile.write");
function snapshot(value, ancestors = /* @__PURE__ */ new Set()) {
	if (typeof value === "function") throw new TypeError("volatile config cannot contain functions");
	if (value === null || typeof value !== "object") return value;
	if (ancestors.has(value)) throw new TypeError("volatile config cannot contain cycles");
	ancestors.add(value);
	try {
		if (Array.isArray(value)) return Object.freeze(value.map((item) => snapshot(item, ancestors)));
		if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError("volatile config objects must be plain objects or arrays");
		return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item, ancestors)])));
	} finally {
		ancestors.delete(value);
	}
}
/**
* Create a detached reference containing an immutable copy of the supplied data.
* @param value - validated config data; class instances and functions are unsupported.
* @returns a reference whose value is updated only by its owning runtime.
*/
function createVolatile(value) {
	let current = snapshot(value);
	return Object.freeze({
		get: () => current,
		[write]: (value$1) => {
			current = value$1;
		}
	});
}
/**
* Identify references across ESM/CJS copies of the shared library.
* @param value - a parsed config value.
* @returns whether the value implements the shared reference protocol.
*/
function isVolatile(value) {
	return typeof value === "object" && value !== null && write in value;
}
/** Test values using `instanceof` with a `toStringTag` fallback. */
function is(type, value) {
	if (arguments.length === 1) return (value$1) => is(type, value$1);
	return type in globalThis && value instanceof globalThis[type] || Object.prototype.toString.call(value).slice(8, -1) === type;
}
function isArrayBufferLike(value) {
	return is("ArrayBuffer", value) || is("SharedArrayBuffer", value);
}
function isArrayBufferSource(value) {
	return isArrayBufferLike(value) || ArrayBuffer.isView(value);
}
/** Binary source detection and base64/hex conversion helpers. */
var Binary;
(function(Binary$1) {
	Binary$1.is = isArrayBufferLike;
	Binary$1.isSource = isArrayBufferSource;
	function fromSource(source) {
		if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
		else return source;
	}
	Binary$1.fromSource = fromSource;
	function toBase64(source) {
		source = fromSource(source);
		if (typeof Buffer !== "undefined") return Buffer.from(source).toString("base64");
		let binary = "";
		const bytes = new Uint8Array(source);
		for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
		return btoa(binary);
	}
	Binary$1.toBase64 = toBase64;
	function fromBase64(source) {
		if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "base64"));
		return Uint8Array.from(atob(source), (c) => c.charCodeAt(0));
	}
	Binary$1.fromBase64 = fromBase64;
	function toHex(source) {
		source = fromSource(source);
		if (typeof Buffer !== "undefined") return Buffer.from(source).toString("hex");
		return Array.from(new Uint8Array(source), (byte) => byte.toString(16).padStart(2, "0")).join("");
	}
	Binary$1.toHex = toHex;
	function fromHex(source) {
		if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "hex"));
		const hex = source.length % 2 === 0 ? source : source.slice(0, source.length - 1);
		const buffer = [];
		for (let i = 0; i < hex.length; i += 2) buffer.push(parseInt(`${hex[i]}${hex[i + 1]}`, 16));
		return Uint8Array.from(buffer).buffer;
	}
	Binary$1.fromHex = fromHex;
})(Binary || (Binary = {}));
/** Decode a base64 string into binary data. */
const base64ToArrayBuffer = Binary.fromBase64;
/** Encode binary data as base64. */
const arrayBufferToBase64 = Binary.toBase64;
/** Decode a hex string into binary data. */
const hexToArrayBuffer = Binary.fromHex;
/** Encode binary data as hex. */
const arrayBufferToHex = Binary.toHex;
/** Deep-clone common JavaScript values while preserving prototypes and cycles. */
function clone(source, refs = /* @__PURE__ */ new Map()) {
	if (!source || typeof source !== "object") return source;
	if (is("Date", source)) return new Date(source.valueOf());
	if (is("RegExp", source)) return new RegExp(source.source, source.flags);
	if (isArrayBufferLike(source)) return source.slice(0);
	if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
	const cached = refs.get(source);
	if (cached) return cached;
	if (Array.isArray(source)) {
		const result$1 = [];
		refs.set(source, result$1);
		source.forEach((value, index) => {
			result$1[index] = Reflect.apply(clone, null, [value, refs]);
		});
		return result$1;
	}
	const result = Object.create(Object.getPrototypeOf(source));
	refs.set(source, result);
	for (const key of Reflect.ownKeys(source)) {
		const descriptor = { ...Reflect.getOwnPropertyDescriptor(source, key) };
		if ("value" in descriptor) descriptor.value = Reflect.apply(clone, null, [descriptor.value, refs]);
		Reflect.defineProperty(result, key, descriptor);
	}
	return result;
}
/**
* Compare values recursively, treating two volatile references as equal regardless of value.
* Strict comparison distinguishes null/undefined, treats opaque objects by identity,
* compares URLs by normalized href, treats array holes as undefined, and considers distinct cyclic structures unequal.
* @param a - first value.
* @param b - second value.
* @param strict - whether to require strict data equality outside volatile references.
* @returns whether the values compare equal.
*/
function deepEqual(a, b, strict) {
	const ancestors = /* @__PURE__ */ new Set();
	function compare(a$1, b$1) {
		if (a$1 === b$1) return true;
		if (isVolatile(a$1) || isVolatile(b$1)) return isVolatile(a$1) && isVolatile(b$1);
		if (!strict && isNullable(a$1) && isNullable(b$1)) return true;
		if (typeof a$1 !== typeof b$1 || typeof a$1 !== "object" || !a$1 || !b$1) return false;
		if (ancestors.has(a$1)) return false;
		function check(test, then) {
			return test(a$1) ? test(b$1) ? then(a$1, b$1) : false : test(b$1) ? false : void 0;
		}
		ancestors.add(a$1);
		try {
			return check(Array.isArray, (a$2, b$2) => {
				if (a$2.length !== b$2.length) return false;
				for (let index = 0; index < a$2.length; index++) if (!compare(a$2[index], b$2[index])) return false;
				return true;
			}) ?? check(is("Date"), (a$2, b$2) => a$2.valueOf() === b$2.valueOf()) ?? check(is("URL"), (a$2, b$2) => a$2.href === b$2.href) ?? check(is("RegExp"), (a$2, b$2) => a$2.source === b$2.source && a$2.flags === b$2.flags) ?? check(isArrayBufferLike, (a$2, b$2) => {
				if (a$2.byteLength !== b$2.byteLength) return false;
				const viewA = new Uint8Array(a$2);
				const viewB = new Uint8Array(b$2);
				for (let i = 0; i < viewA.length; i++) if (viewA[i] !== viewB[i]) return false;
				return true;
			}) ?? ((!strict || [a$1, b$1].every((value) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) && Object.keys({
				...a$1,
				...b$1
			}).every((key) => compare(a$1[key], b$1[key])));
		} finally {
			ancestors.delete(a$1);
		}
	}
	return compare(a, b);
}
function tokenize(source, delimiters, delimiter) {
	const output = [];
	let state = 0;
	for (let i = 0; i < source.length; i++) {
		const code = source.charCodeAt(i);
		if (code >= 65 && code <= 90) {
			if (state === 1) {
				const next = source.charCodeAt(i + 1);
				if (next >= 97 && next <= 122) output.push(delimiter);
				output.push(code + 32);
			} else {
				if (state !== 0) output.push(delimiter);
				output.push(code + 32);
			}
			state = 1;
		} else if (code >= 97 && code <= 122) {
			output.push(code);
			state = 2;
		} else if (delimiters.includes(code)) {
			if (state !== 0) output.push(delimiter);
			state = 0;
		} else output.push(code);
	}
	return String.fromCharCode(...output);
}
/** Convert text to dash-delimited parameter case. */
function paramCase(source) {
	return tokenize(source, [45, 95], 45);
}
/** Runtime alias for `paramCase`. */
const hyphenate = paramCase;
/** Time constants plus parsing and formatting helpers. */
var Time;
(function(Time$1) {
	Time$1.millisecond = 1;
	Time$1.second = 1e3;
	Time$1.minute = Time$1.second * 60;
	Time$1.hour = Time$1.minute * 60;
	Time$1.day = Time$1.hour * 24;
	Time$1.week = Time$1.day * 7;
	let timezoneOffset = (/* @__PURE__ */ new Date()).getTimezoneOffset();
	function setTimezoneOffset(offset) {
		timezoneOffset = offset;
	}
	Time$1.setTimezoneOffset = setTimezoneOffset;
	function getTimezoneOffset() {
		return timezoneOffset;
	}
	Time$1.getTimezoneOffset = getTimezoneOffset;
	function getDateNumber(date = /* @__PURE__ */ new Date(), offset) {
		if (typeof date === "number") date = new Date(date);
		if (offset === void 0) offset = timezoneOffset;
		return Math.floor((date.valueOf() / Time$1.minute - offset) / 1440);
	}
	Time$1.getDateNumber = getDateNumber;
	function fromDateNumber(value, offset) {
		const date = new Date(value * Time$1.day);
		if (offset === void 0) offset = timezoneOffset;
		return new Date(+date + offset * Time$1.minute);
	}
	Time$1.fromDateNumber = fromDateNumber;
	const numeric = /\d+(?:\.\d+)?/.source;
	const timeRegExp = /* @__PURE__ */ new RegExp(`^${[
		"w(?:eek(?:s)?)?",
		"d(?:ay(?:s)?)?",
		"h(?:our(?:s)?)?",
		"m(?:in(?:ute)?(?:s)?)?",
		"s(?:ec(?:ond)?(?:s)?)?"
	].map((unit) => `(${numeric}${unit})?`).join("")}$`);
	function parseTime(source) {
		const capture = timeRegExp.exec(source);
		if (!capture) return 0;
		return (parseFloat(capture[1]) * Time$1.week || 0) + (parseFloat(capture[2]) * Time$1.day || 0) + (parseFloat(capture[3]) * Time$1.hour || 0) + (parseFloat(capture[4]) * Time$1.minute || 0) + (parseFloat(capture[5]) * Time$1.second || 0);
	}
	Time$1.parseTime = parseTime;
	function parseDate(date) {
		const parsed = parseTime(date);
		if (parsed) date = Date.now() + parsed;
		else if (/^\d{1,2}(:\d{1,2}){1,2}$/.test(date)) date = `${(/* @__PURE__ */ new Date()).toLocaleDateString()}-${date}`;
		else if (/^\d{1,2}-\d{1,2}-\d{1,2}(:\d{1,2}){1,2}$/.test(date)) date = `${(/* @__PURE__ */ new Date()).getFullYear()}-${date}`;
		return date ? new Date(date) : /* @__PURE__ */ new Date();
	}
	Time$1.parseDate = parseDate;
	function format(ms) {
		const abs = Math.abs(ms);
		if (abs >= Time$1.day - Time$1.hour / 2) return Math.round(ms / Time$1.day) + "d";
		else if (abs >= Time$1.hour - Time$1.minute / 2) return Math.round(ms / Time$1.hour) + "h";
		else if (abs >= Time$1.minute - Time$1.second / 2) return Math.round(ms / Time$1.minute) + "m";
		else if (abs >= Time$1.second) return Math.round(ms / Time$1.second) + "s";
		return ms + "ms";
	}
	Time$1.format = format;
	function toDigits(source, length = 2) {
		return source.toString().padStart(length, "0");
	}
	Time$1.toDigits = toDigits;
	function template(template$1, time = /* @__PURE__ */ new Date()) {
		return template$1.replace("yyyy", time.getFullYear().toString()).replace("yy", time.getFullYear().toString().slice(2)).replace("MM", toDigits(time.getMonth() + 1)).replace("dd", toDigits(time.getDate())).replace("hh", toDigits(time.getHours())).replace("mm", toDigits(time.getMinutes())).replace("ss", toDigits(time.getSeconds())).replace("SSS", toDigits(time.getMilliseconds(), 3));
	}
	Time$1.template = template;
})(Time || (Time = {}));

//#endregion
//#region node_modules/@deepseek-ai/cordis/lib/index.js
/** Ordered collection of disposable values with O(1) deletion by value. */
var DisposableList = class {
	sn = 0;
	map = /* @__PURE__ */ new Map();
	weak = /* @__PURE__ */ new WeakMap();
	get length() {
		return this.map.size;
	}
	push(value) {
		const sn = ++this.sn;
		this.map.set(sn, value);
		this.weak.set(value, sn);
		return () => this.map.delete(sn);
	}
	delete(value) {
		const sn = this.weak.get(value);
		if (!sn) return false;
		return this.map.delete(sn);
	}
	clear() {
		const values = [...this.map.values()];
		this.map.clear();
		return values.reverse();
	}
	[Symbol.iterator]() {
		return this.map.values();
	}
	[Symbol.for("nodejs.util.inspect.custom")]() {
		return [...this];
	}
};
/** Shared symbols used to avoid public property-name collisions. */
const symbols = {
	shadow: Symbol.for("cordis.shadow"),
	caller: Symbol.for("cordis.caller"),
	receiver: Symbol.for("cordis.receiver"),
	original: Symbol.for("cordis.original"),
	decorator: Symbol.for("cordis.decorator"),
	initHooks: Symbol.for("cordis.initHooks"),
	checkProto: Symbol.for("cordis.checkProto"),
	root: Symbol.for("cordis.root"),
	effect: Symbol.for("cordis.effect"),
	filter: Symbol.for("cordis.filter"),
	isolate: Symbol.for("cordis.isolate"),
	intercept: Symbol.for("cordis.intercept"),
	init: Symbol.for("cordis.init"),
	check: Symbol.for("cordis.check"),
	invoke: Symbol.for("cordis.invoke"),
	metadata: Symbol.for("cordis.metadata"),
	extend: Symbol.for("cordis.extend"),
	tracker: Symbol.for("cordis.tracker"),
	mergeIntercept: Symbol.for("cordis.mergeIntercept"),
	resolveIntercept: Symbol.for("cordis.resolveIntercept")
};
const GeneratorFunction = function* () {}.constructor;
const AsyncGeneratorFunction = async function* () {}.constructor;
/** Return true when a plugin callback should be constructed with `new`. */
function isConstructor(func) {
	if (!func.prototype) return false;
	if (func instanceof GeneratorFunction) return false;
	if (AsyncGeneratorFunction !== Function && func instanceof AsyncGeneratorFunction) return false;
	return true;
}
/** Merge two prototype chains while preserving descriptors from `proto1`. */
function joinPrototype(proto1, proto2) {
	if (proto1 === Object.prototype) return proto2;
	const result = Object.create(joinPrototype(Object.getPrototypeOf(proto1), proto2));
	for (const key of Reflect.ownKeys(proto1)) Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(proto1, key));
	return result;
}
/** Return true for non-null objects and functions. */
function isObject(value) {
	return value && (typeof value === "object" || typeof value === "function");
}
/** Find a property descriptor by walking an object's prototype chain. */
function getPropertyDescriptor(target, prop) {
	let proto = target;
	while (proto) {
		const desc = Reflect.getOwnPropertyDescriptor(proto, prop);
		if (desc) return desc;
		proto = Object.getPrototypeOf(proto);
	}
}
/** Wrap services/functions so method calls see the caller's active context. */
function getTraceable(ctx, value) {
	if (!isObject(value)) return value;
	if (Object.hasOwn(value, symbols.shadow)) return Object.getPrototypeOf(value);
	const tracker = value[symbols.tracker];
	if (!tracker) return value;
	return createTraceable(ctx, value, tracker);
}
/** Return a proxy that overlays readonly or writable properties onto a target. */
function withProps(target, props) {
	if (!props) return target;
	return new Proxy(target, {
		get: (target$1, prop, receiver) => {
			if (prop in props && prop !== "constructor") return Reflect.get(props, prop, receiver);
			return Reflect.get(target$1, prop, receiver);
		},
		set: (target$1, prop, value, receiver) => {
			if (prop in props && prop !== "constructor") return Reflect.set(props, prop, value, receiver);
			return Reflect.set(target$1, prop, value, receiver);
		}
	});
}
function withProp(target, prop, value) {
	return withProps(target, Object.defineProperty(Object.create(null), prop, {
		value,
		writable: false
	}));
}
function createShadow(useSite, target, property$1, receiver) {
	if (!property$1) return receiver;
	const value = getPropertyDescriptor(target, property$1)?.value;
	if (!value) return receiver;
	const defSite = value[symbols.shadow] ?? value;
	return withProp(receiver, property$1, useSite.extend({ [symbols.shadow]: defSite }));
}
function createShadowMethod(ctx, value, outer, shadow) {
	return new Proxy(value, { apply: (target, thisArg, args) => {
		if (thisArg === outer) thisArg = shadow;
		return getTraceable(ctx, Reflect.apply(target, thisArg, args));
	} });
}
function createTraceable(ctx, value, tracker) {
	const defSite = ctx[symbols.shadow] ?? ctx;
	const useSite = ctx[symbols.shadow] ? Object.getPrototypeOf(ctx) : ctx;
	const proxy = new Proxy(value, {
		get: (target, prop, receiver) => {
			if (prop === symbols.original) return target;
			if (prop === symbols.caller) return defSite;
			if (prop === tracker.property) return useSite;
			if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
			if (tracker.associate && useSite.reflect.props[`${tracker.associate}.${prop}`]) return Reflect.get(ctx, `${tracker.associate}.${prop}`, withProp(ctx, symbols.receiver, receiver));
			let shadow, innerValue;
			const desc = getPropertyDescriptor(target, prop);
			if (desc && "value" in desc) innerValue = desc.value;
			else {
				shadow = createShadow(useSite, target, tracker.property, receiver);
				innerValue = Reflect.get(target, prop, shadow);
			}
			const innerTracker = innerValue?.[symbols.tracker];
			if (innerTracker) return createTraceable(useSite, innerValue, innerTracker);
			else if (!tracker.noShadow && typeof innerValue === "function") {
				shadow ??= createShadow(useSite, target, tracker.property, receiver);
				return createShadowMethod(useSite, innerValue, receiver, shadow);
			} else return innerValue;
		},
		set: (target, prop, value$1, receiver) => {
			if (prop === symbols.original) return false;
			if (prop === symbols.caller) return false;
			if (prop === tracker.property) return false;
			if (typeof prop === "symbol") return Reflect.set(target, prop, value$1, receiver);
			if (tracker.associate && useSite.reflect.props[`${tracker.associate}.${prop}`]) return Reflect.set(ctx, `${tracker.associate}.${prop}`, value$1, withProp(ctx, symbols.receiver, receiver));
			const shadow = createShadow(useSite, target, tracker.property, receiver);
			return Reflect.set(target, prop, value$1, shadow);
		},
		apply: (target, thisArg, args) => {
			return applyTraceable(tracker.noShadow ? proxy : createShadow(useSite, target, tracker.property, proxy), target, thisArg, args);
		}
	});
	return proxy;
}
function applyTraceable(proxy, value, thisArg, args) {
	if (!value[symbols.invoke]) return Reflect.apply(value, thisArg, args);
	return value[symbols.invoke].apply(proxy, args);
}
/** Create a callable service object that dispatches through `symbols.invoke`. */
function createCallable(name$1, proto, tracker) {
	const self = function(...args) {
		const proxy = createTraceable(self["ctx"], self, tracker);
		return Reflect.apply(proxy, this, args);
	};
	defineProperty(self, "name", name$1);
	return Object.setPrototypeOf(self, proto);
}
function handleError(info, reason, getOuterStack) {
	const innerLines = info.error.stack.split("\n");
	if (typeof reason?.stack !== "string") {
		const outerError = new Error(reason);
		const lines$1 = outerError.stack.split("\n");
		lines$1.splice(1, Infinity, ...getOuterStack());
		outerError.stack = lines$1.join("\n");
		throw outerError;
	}
	const lines = reason.stack.split("\n");
	let index = lines.indexOf(innerLines[2]);
	if (index === -1) throw reason;
	index -= info.offset;
	while (index > 0) {
		if (!lines[index - 1].endsWith(" (<anonymous>)")) break;
		index -= 1;
	}
	lines.splice(index, Infinity, ...getOuterStack());
	reason.stack = lines.join("\n");
	throw reason;
}
/** Run a callback and splice outer call-site frames into thrown async errors. */
function composeError(callback, getOuterStack = buildOuterStack()) {
	const info = {
		offset: 1,
		error: /* @__PURE__ */ new Error()
	};
	try {
		const result = callback(info);
		if (isObject(result) && "then" in result) return result.then(void 0, (reason) => handleError(info, reason, getOuterStack));
		else return result;
	} catch (reason) {
		handleError(info, reason, getOuterStack);
	}
}
/** Capture a lazy stack-frame supplier for later error composition. */
function buildOuterStack(offset = 0) {
	const outerError = /* @__PURE__ */ new Error();
	return () => outerError.stack.split("\n").slice(3 + offset);
}
const kValidationError$1 = Symbol.for("ValidationError");
/** Error raised when plugin configuration fails standard-schema validation. */
var ValidationError$1 = class ValidationError$2 extends TypeError {
	issues;
	name = "ValidationError";
	/**
	* Build the aggregated message from schema issues.
	*
	* @param issues — the standard-schema issues, one message line each.
	*/
	constructor(issues) {
		super(`invalid config:\n` + issues.map((issue) => {
			if (issue.path?.length) return `  - ${issue.message} (at ${ValidationError$2.formatPath(issue.path)})`;
			else return `  - ${issue.message}`;
		}).join("\n"));
		this.issues = issues;
	}
	/**
	* Test whether a value is a config `ValidationError`, including one from another copy of Cordis.
	*
	* @param error — the value to test.
	* @returns `true` if `error` carries the global validation-error brand.
	*/
	static is(error) {
		return !!error?.[kValidationError$1];
	}
	/**
	* Convert an issue path to plain property keys.
	*
	* @param path — the standard-schema issue path; segments may be `{ key }` objects.
	* @returns the property keys, or an empty array when the issue has no path.
	*/
	static normalizePath(path = []) {
		return path.map((segment) => typeof segment === "object" ? segment.key : segment);
	}
	/**
	* Format an issue path as a dotted string.
	*
	* @param path — the standard-schema issue path.
	* @returns the keys joined with `.`.
	*/
	static formatPath(path) {
		return ValidationError$2.normalizePath(path).map(String).join(".");
	}
};
Object.defineProperty(ValidationError$1.prototype, kValidationError$1, { value: true });
/**
* Validate and normalize config for a plugin runtime before it starts.
*
* @param runtime — the plugin runtime whose `Config` schema to apply.
* @param config — the raw user config.
* @returns the validated config, or `config` unchanged if the runtime has no schema.
* @throws {ValidationError} when validation reports issues.
*/
function resolveConfig(runtime, config) {
	if (!runtime.Config) return config;
	const result = runtime.Config["~standard"].validate(config);
	if ("then" in result) throw new TypeError("Async config validation is not supported");
	if (result.issues) throw new ValidationError$1(result.issues);
	else return result.value;
}
const effectInertia = /* @__PURE__ */ new WeakMap();
function runDisposable(dispose) {
	const result = dispose();
	return effectInertia.get(dispose)?.() ?? result;
}
/** Notify plugin teardown without allowing one observer to break ownership cleanup. */
function emitPluginDisposed(context, fiber) {
	const args = ["internal/plugin", fiber];
	let callbacks;
	try {
		callbacks = context.events.dispatch("emit", args);
	} catch (error) {
		context.logger.error(error);
		return;
	}
	for (const callback of callbacks) try {
		const returned = callback(...args);
		Promise.resolve(returned).catch((error) => context.logger.error(error));
	} catch (error) {
		context.logger.error(error);
	}
}
/** Framework error with a stable machine-readable code. */
var CordisError = class CordisError$1 extends Error {
	code;
	/**
	* @param code — the stable error code; also the default message.
	* @param message — optional human-readable override.
	*/
	constructor(code, message) {
		super(message ?? CordisError$1.Code[code]);
		this.code = code;
	}
};
/** Cordis error code definitions. */
(function(CordisError$1) {
	CordisError$1.Code = { INACTIVE_EFFECT: "cannot create effect on inactive context" };
})(CordisError || (CordisError = {}));
const INACTIVE = "__INACTIVE__";
/**
* Runtime instance of one plugin application.
*
* A fiber tracks dependency state, raw and effective config, lifecycle effects, and
* cleanup for the plugin context returned by `ctx.plugin()`.
*/
var Fiber = class {
	parent;
	inject;
	runtime;
	/** Unique id within the registry; 0 for the root fiber, `null` once disposed. */
	uid;
	/** The context this fiber's plugin runs in (extends the parent context). */
	ctx;
	/** Raw plugin input retained for the next activation. */
	config;
	/** Current lifecycle state; transitions emit `internal/status`. */
	state = 0;
	/** Dispose this fiber: unload the plugin, then settle once cleanup finished. */
	dispose;
	/** Required implementations retained through dependent teardown. */
	committed;
	/** Service implementations owned by this fiber, including isolated provisions. */
	provisions = /* @__PURE__ */ new Set();
	/** The in-flight load/unload transition, if one is currently running. */
	inertia;
	_hooks = Object.create(null);
	_disposables = new DisposableList();
	context;
	_error;
	_revision = 0;
	_configRevision = 0;
	_effectiveConfig;
	_runner;
	_store = Object.create(null);
	_release;
	/**
	* Create a fiber. Plugin authors normally obtain fibers from `ctx.plugin()`
	* rather than constructing them directly.
	*
	* @param parent — the context the plugin was loaded from.
	* @param config — raw config, validated against the runtime's schema.
	* @param inject — resolved dependency map (service name → intercept config).
	* @param runtime — the shared plugin runtime, or `null` for the root fiber.
	* @param getOuterStack — captures the caller stack for effect diagnostics.
	*/
	constructor(parent, config, inject$1, runtime, getOuterStack) {
		this.parent = parent;
		this.inject = inject$1;
		this.runtime = runtime;
		this.config = config;
		const collect = (dispose) => {
			this._disposables.push(dispose);
		};
		if (runtime) {
			this.uid = parent.registry.counter;
			this.ctx = this.context = parent.extend({ fiber: this });
			this._runner = {
				epoch: INACTIVE,
				getOuterStack,
				execute: function() {
					const config$1 = this.resolveConfig(this.config);
					this._effectiveConfig = config$1;
					if (isConstructor(runtime.callback)) {
						const instance = new runtime.callback(this.ctx, config$1);
						for (const hook of instance?.[symbols.initHooks] ?? []) hook();
						return instance?.[symbols.init]?.();
					} else return runtime.callback(this.ctx, config$1);
				},
				collect
			};
			this.dispose = parent.fiber.effect(() => {
				const remove = runtime.fibers.push(this);
				return async () => {
					this.uid = null;
					emitPluginDisposed(this.context, this);
					if (this.ctx.registry.has(runtime.callback)) {
						remove();
						if (!runtime.fibers.length) this.ctx.registry.delete(runtime.callback);
					}
					this._setEpoch(INACTIVE);
					if (!this.inertia) this._updateState(() => {
						this.inertia = this._unload();
						return 5;
					});
					while (this.inertia) await this.inertia;
					this._updateState(() => {});
				};
			}, "ctx.plugin()");
			try {
				this.context.emit("internal/plugin", this);
			} catch (error) {
				Promise.resolve(this.dispose()).catch((reason) => this.ctx.logger.error(reason));
				throw error;
			}
			if (this.uid !== null && parent.fiber.state !== 5) {
				for (const name$1 of Object.keys(this.inject)) this._checkImpl(name$1);
				this._refresh();
			}
		} else {
			this.uid = 0;
			this.ctx = this.context = parent;
			this.state = 2;
			this.committed = Object.create(null);
			this._runner = {
				epoch: "0",
				getOuterStack,
				execute: () => {},
				collect
			};
			this.dispose = () => this.restart();
		}
	}
	/** The plugin's display name, inherited from the nearest named ancestor, else `'root'`. */
	get name() {
		let fiber = this;
		do {
			if (fiber.runtime?.name) return fiber.runtime.name;
			fiber = fiber.parent.fiber;
		} while (fiber !== fiber.parent.fiber);
		return "root";
	}
	/**
	* Throw if the fiber has already been disposed.
	*
	* @returns nothing when the fiber is still active.
	* @throws {CordisError} `INACTIVE_EFFECT` when the fiber's uid has been cleared.
	*/
	assertActive() {
		if (this.uid !== null) return;
		throw new CordisError("INACTIVE_EFFECT");
	}
	_execute(runner) {
		const oldEpoch = runner.epoch;
		return composeError((info) => {
			const safeCollect = (dispose) => {
				if (typeof dispose === "function") runner.collect(dispose);
				else if (!isNullable(dispose)) throw new TypeError("Invalid effect");
			};
			const effect = runner.execute.call(this);
			if (typeof effect === "function") return runner.collect(effect);
			else if (isNullable(effect)) {} else if (!isObject(effect)) throw new TypeError("Invalid effect");
			else if ("then" in effect) return effect.then(safeCollect);
			else if (Symbol.iterator in effect) {
				info.error = /* @__PURE__ */ new Error();
				const iter = effect[Symbol.iterator]();
				while (true) {
					const result = iter.next();
					safeCollect(result.value);
					if (result.done) return;
				}
			} else if (Symbol.asyncIterator in effect) {
				const iter = effect[Symbol.asyncIterator]();
				return (async () => {
					await Promise.resolve();
					info.error = /* @__PURE__ */ new Error();
					while (true) {
						if (runner.epoch !== oldEpoch) return;
						const result = await iter.next();
						safeCollect(result.value);
						if (result.done) return;
					}
				})();
			} else throw new TypeError("Invalid effect");
		}, runner.getOuterStack);
	}
	effect(execute, label = "anonymous") {
		this.assertActive();
		if (this.state === 5) throw new CordisError("INACTIVE_EFFECT");
		const disposables = [];
		let disposing = false;
		let disposalTask;
		const dispose = () => {
			if (disposing) return disposalTask;
			disposing = true;
			let task$1;
			for (const disposable of disposables.splice(0).reverse()) if (task$1) task$1 = task$1.then(() => runDisposable(disposable));
			else {
				const result = runDisposable(disposable);
				if (isObject(result) && "then" in result) task$1 = result;
			}
			return disposalTask = task$1;
		};
		const meta = {
			label,
			children: []
		};
		const runner = {
			execute,
			epoch: true,
			collect: (dispose$1) => {
				disposables.push(dispose$1);
				this._disposables.delete(dispose$1);
				if (dispose$1[symbols.effect]) meta.children.push(dispose$1[symbols.effect]);
			},
			getOuterStack: buildOuterStack()
		};
		let task;
		let executing = true;
		let resolveSetup;
		let rejectSetup;
		let setupBarrier;
		let setupFailed = false;
		let inFlight;
		let removeWrapper = () => false;
		const waitForSetup = () => {
			setupBarrier ??= new Promise((resolve, reject) => {
				resolveSetup = resolve;
				rejectSetup = reject;
			});
			return setupBarrier;
		};
		const disposeAfter = (setup) => {
			return Promise.resolve(setup).then(() => dispose(), async (reason) => {
				await dispose();
				throw reason;
			});
		};
		const finalizeDisposal = (callback) => {
			let result;
			try {
				result = callback();
			} catch (error) {
				removeWrapper();
				throw error;
			}
			if (isObject(result) && "then" in result) {
				const pending = Promise.resolve(result).finally(() => {
					removeWrapper();
					if (inFlight === pending) inFlight = void 0;
				});
				return inFlight = pending;
			}
			removeWrapper();
			return result;
		};
		const wrapper = defineProperty(() => {
			if (!runner.epoch) return setupFailed ? inFlight : void 0;
			runner.epoch = false;
			return finalizeDisposal(() => {
				if (executing) return disposeAfter(waitForSetup());
				return task ? disposeAfter(task) : dispose();
			});
		}, symbols.effect, meta);
		effectInertia.set(wrapper, () => inFlight);
		removeWrapper = this._disposables.push(wrapper);
		try {
			task = this._execute(runner);
		} catch (reason) {
			executing = false;
			setupFailed = true;
			runner.epoch = false;
			let cleanup;
			try {
				cleanup = finalizeDisposal(dispose);
			} finally {
				rejectSetup?.(reason);
			}
			if (isObject(cleanup) && "then" in cleanup) cleanup.catch((error) => this.ctx.logger.error(error));
			throw reason;
		}
		executing = false;
		if (setupBarrier) Promise.resolve(task).then(resolveSetup, rejectSetup);
		task?.catch(() => {
			if (!runner.epoch) return dispose();
			return finalizeDisposal(dispose);
		}).catch((error) => this.ctx.logger.error(error));
		const disposeAsync = () => {
			if (!runner.epoch) return;
			runner.epoch = false;
			return finalizeDisposal(dispose);
		};
		wrapper.then = async (onFulfilled, onRejected) => {
			return Promise.resolve(task).then(() => disposeAsync).then(onFulfilled, onRejected);
		};
		return wrapper;
	}
	/**
	* Return metadata for currently registered effects.
	*
	* @returns one {@link EffectMeta} tree per labeled live effect.
	*/
	getEffects() {
		return [...this._disposables].map((dispose) => dispose[symbols.effect]).filter(Boolean);
	}
	_getState() {
		if (this.uid === null) return 4;
		if (this._error) return 3;
		if (this._runner.epoch !== INACTIVE) return 2;
		return 0;
	}
	_updateState(callback) {
		const oldState = this.state;
		this.state = callback() ?? this._getState();
		if (oldState === this.state) return;
		this.context.emit("internal/status", this, oldState);
		if (oldState !== 2 && this.state !== 2) return;
		for (const key of Reflect.ownKeys(this.ctx.reflect.store)) {
			const impl = this.ctx.reflect.store[key];
			if (impl.ctx.fiber !== this) continue;
			this.ctx.isolate(impl.name, impl.isolate).reflect.notify([impl.name]);
		}
	}
	_checkImpl(name$1) {
		const impl = this.ctx.reflect._getImpl(name$1, true);
		if (!impl) return delete this._store[name$1];
		try {
			if (impl.check && !impl.check.call(getTraceable(this.ctx, impl.value))) return delete this._store[name$1];
		} catch (error) {
			impl.ctx.logger.error(error);
			return delete this._store[name$1];
		}
		this._store[name$1] = impl;
	}
	_refresh() {
		let epoch = `${this._revision}`;
		for (const name$1 of Object.keys(this.inject)) {
			const impl = this._store[name$1];
			if (!impl) {
				epoch = INACTIVE;
				break;
			}
			epoch += ":" + impl.uid;
		}
		this._setEpoch(epoch);
	}
	_setEpoch(epoch) {
		const oldEpoch = this._runner.epoch;
		if (epoch === oldEpoch) return;
		if (this._error) return;
		this._runner.epoch = epoch;
		if (this.inertia) return;
		this._updateState(() => {
			if (epoch !== INACTIVE && oldEpoch === INACTIVE) {
				this.inertia = this._reload();
				return 1;
			} else {
				this.inertia = this._unload();
				return 5;
			}
		});
	}
	/** Raw input retained for the next activation, without evaluating expressions or validating it. */
	get rawConfig() {
		return this.ctx.fiber.config;
	}
	/** Retain raw input without changing the running config or triggering an update. */
	set rawConfig(config) {
		this.ctx.fiber.config = config;
		this.ctx.fiber._configRevision++;
	}
	/**
	* The object passed to plugin activation or the latest successful update that retained the instance.
	* Candidate resolution does not publish it; volatile updates retain its references.
	* Undefined before activation and readable after unload; callers requiring a live instance check `state`.
	*/
	get effectiveConfig() {
		return this.ctx.fiber._effectiveConfig;
	}
	/**
	* Evaluate and validate a candidate using this fiber's `internal/config` hooks and runtime schema.
	* Does not publish the result, replace raw input, or commit running volatile references.
	* Required injections must be available when a hook uses them.
	* @param config Raw candidate input.
	* @returns The candidate's resolved config, retaining the schema's result identity.
	* @throws {ValidationError} when the runtime schema rejects the candidate; hook errors propagate.
	*/
	resolveConfig(config) {
		const fiber = this.ctx.fiber;
		return fiber.context.waterfall("internal/config", fiber, () => config);
	}
	async _reload() {
		this.committed = { ...this._store };
		for (const impl of Object.values(this.committed)) {
			if (impl.ctx.fiber === this) continue;
			impl.dependents.add(this);
		}
		const oldEpoch = this._runner.epoch;
		try {
			await Promise.resolve();
			if (this._runner.epoch === oldEpoch) await this._execute(this._runner);
		} catch (reason) {
			this.ctx.logger.error(reason);
			if (this._runner.epoch === oldEpoch) {
				this._error = reason;
				this._runner.epoch = INACTIVE;
			}
		}
		this._updateState(() => {
			if (this._runner.epoch === oldEpoch) this.inertia = void 0;
			else {
				this.inertia = this._unload();
				return 5;
			}
		});
	}
	async _unload() {
		while ([...this.provisions].some((impl) => impl.dependents.size)) await new Promise((resolve) => this._release = resolve);
		this._release = void 0;
		await Promise.all(this._disposables.clear().map(async (dispose) => {
			try {
				await composeError(async (info) => {
					await Promise.resolve();
					info.error = /* @__PURE__ */ new Error();
					await runDisposable(dispose);
				}, this._runner.getOuterStack);
			} catch (reason) {
				this.ctx.logger.error(reason);
			}
		}));
		for (const impl of Object.values(this.committed ?? {})) {
			if (!impl.dependents.delete(this) || impl.dependents.size) continue;
			impl.release?.();
			impl.ctx.fiber._release?.();
		}
		this.committed = void 0;
		this._updateState(() => {
			if (this._runner.epoch === INACTIVE) this.inertia = void 0;
			else {
				this.inertia = this._reload();
				return 1;
			}
		});
	}
	/**
	* Wait for current lifecycle work and rethrow startup errors.
	*
	* @returns this fiber, once it has settled into a stable state.
	* @throws the config-validation or plugin-startup error, if any.
	*/
	async await() {
		while (this.inertia) await this.inertia;
		if (this._error) throw this._error;
		return this;
	}
	/**
	* Dispose and immediately reload this plugin with its current config.
	*
	* @returns a promise resolving once the reload settled.
	* @throws {CordisError} `INACTIVE_EFFECT` when the fiber is already disposed.
	*/
	async restart() {
		const fiber = this.ctx.fiber;
		fiber.assertActive();
		fiber._revision++;
		fiber._refresh();
		await fiber.await();
	}
	/**
	* Resolve a candidate, retain its raw config and apply it through the update waterfall.
	* @param config Raw config; pending fibers defer resolution until activation.
	* @param noSave Suppress the persistence notification when true.
	* @returns The awaited update/restart result, or undefined when a synchronous listener handles it.
	* @throws {ValidationError} when an active fiber's candidate is invalid.
	*/
	update(config, noSave = false) {
		const fiber = this.ctx.fiber;
		fiber.assertActive();
		const loaded = fiber._runner.epoch !== INACTIVE;
		const resolved = loaded ? fiber.resolveConfig(config) : void 0;
		if (!noSave) fiber.context.emit("internal/commit", fiber, config);
		fiber.config = config;
		fiber._error = void 0;
		const configRevision = ++fiber._configRevision;
		const epoch = fiber._runner.epoch;
		const committed = fiber.committed;
		let restarted = false;
		const restart = () => {
			restarted = true;
			return fiber.restart();
		};
		const publish = () => {
			if (!restarted && fiber.uid !== null && fiber._configRevision === configRevision && fiber._runner.epoch === epoch && fiber.committed === committed) fiber._effectiveConfig = resolved;
		};
		const result = loaded ? fiber.context.waterfall(fiber, "internal/update", resolved, restart) : restart();
		if (result === void 0) {
			publish();
			return;
		}
		const task = Promise.resolve(result).then(publish);
		task.catch(() => {});
		return task;
	}
};
/**
* Return whether an event result should stop a bail-style dispatch.
*
* @param value — a listener's return value.
* @returns `true` unless `value` is `null`, `false`, or `undefined`.
*/
function isBailed(value) {
	return value !== null && value !== false && value !== void 0;
}
function aggregate(name$1, errors) {
	if (!errors.length) return;
	const label = typeof name$1 === "symbol" ? String(name$1) : `"${name$1}"`;
	throw new AggregateError(errors, `one or more listeners of event ${label} failed`);
}
/**
* Event bus installed as `ctx.events` and mixed into every context.
*
* The service supports concurrent, synchronous, serial, bail, and waterfall
* dispatch and automatically disposes listeners with their owning fiber.
*/
var EventsService = class {
	ctx;
	_hooks = Object.create(null);
	constructor(ctx) {
		this.ctx = ctx;
		defineProperty(this, symbols.tracker, {
			property: "ctx",
			noShadow: true
		});
		this.on("internal/listener", function(name$1, listener, options) {
			if (name$1 === "internal/update" && !options.global) {
				const hooks = this.fiber._hooks["internal/update"] ??= new DisposableList();
				const method = options.prepend ? "unshift" : "push";
				return this.fiber.effect(() => {
					let removed = false;
					const dispose = hooks[method](function(config, next) {
						return removed ? next() : listener.call(this, config, next);
					});
					return () => {
						removed = true;
						return dispose();
					};
				}, "ctx.on(\"internal/update\")");
			}
		});
		this.on("internal/update", function(config, next) {
			const cbs = [...this._hooks["internal/update"] || []];
			const _next = () => {
				return (cbs.shift() ?? next).call(this, config, _next);
			};
			return _next();
		}, {
			global: true,
			prepend: true
		});
		this.on("internal/config", (fiber, next) => {
			const config = next();
			return fiber.runtime ? resolveConfig(fiber.runtime, config) : config;
		});
	}
	_resolve(type, args) {
		const thisArg = typeof args[0] === "object" || typeof args[0] === "function" ? args.shift() : null;
		const name$1 = args.shift();
		if ((typeof name$1 !== "string" || !name$1.startsWith("internal/")) && this._hooks["internal/dispatch"]?.length) this.emit("internal/dispatch", type, name$1, args, thisArg);
		const filter = thisArg?.[Context.filter];
		return [
			thisArg,
			(this._hooks[name$1] || []).filter((hook) => hook.global || !filter || filter.call(thisArg, hook.ctx)),
			name$1
		];
	}
	/**
	* Resolve bound callbacks using the event's context filter.
	*
	* DSH retains callback enumeration so a caller can contain each observer
	* failure separately. A callback whose listener was unregistered before it
	* is called does not run; in `waterfall` mode it calls `next` instead.
	*
	* @param type Dispatch mode reported to observers.
	* @param args Dispatch arguments, consumed through the event name.
	* @returns Matching callbacks bound to the dispatch receiver.
	*/
	dispatch(type, args) {
		const [thisArg, hooks] = this._resolve(type, args);
		return hooks.map((hook) => (...args$1) => {
			if (hook.removed) {
				if (type === "waterfall") return args$1.at(-1)();
				return;
			}
			return Reflect.apply(hook.callback, thisArg, args$1);
		});
	}
	/**
	* Run listeners concurrently and wait for all of them.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	* @returns a promise resolving once every listener has settled.
	*/
	async parallel(...args) {
		const [thisArg, hooks, name$1] = this._resolve("parallel", args);
		aggregate(name$1, (await Promise.allSettled(hooks.map(async (hook) => {
			if (!hook.removed) return Reflect.apply(hook.callback, thisArg, args);
		}))).filter((result) => result.status === "rejected").map((error) => error.reason));
	}
	/**
	* Run listeners synchronously without waiting for returned promises.
	*
	* Every listener runs: a synchronous throw is collected and rethrown as one
	* {@link AggregateError} after the remaining listeners, while a rejected
	* promise returned by a listener is logged through that listener's logger.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	*/
	emit(...args) {
		const [thisArg, hooks, name$1] = this._resolve("emit", args);
		const errors = [];
		for (const hook of hooks) {
			if (hook.removed) continue;
			try {
				const result = Reflect.apply(hook.callback, thisArg, args);
				if (isObject(result)) Promise.resolve(result).catch((error) => hook.ctx.logger.error(error));
			} catch (error) {
				errors.push(error);
			}
		}
		aggregate(name$1, errors);
	}
	/**
	* Run listeners in order, awaiting each, until one returns a bail value.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	* @returns the first bail value (see {@link isBailed}), if any.
	*/
	async serial(...args) {
		const [thisArg, hooks] = this._resolve("serial", args);
		for (const hook of hooks) {
			if (hook.removed) continue;
			const result = await Reflect.apply(hook.callback, thisArg, args);
			if (isBailed(result)) return result;
		}
	}
	/**
	* Run listeners synchronously until one returns a bail value.
	*
	* @param args — optional `this`, the event name, then listener arguments.
	* @returns the first bail value (see {@link isBailed}), if any.
	*/
	bail(...args) {
		const [thisArg, hooks] = this._resolve("bail", args);
		for (const hook of hooks) {
			if (hook.removed) continue;
			const result = Reflect.apply(hook.callback, thisArg, args);
			if (isBailed(result)) return result;
		}
	}
	/**
	* Compose listeners around the final `next` callback.
	*
	* The last dispatch argument is treated as the innermost `next`. Listeners
	* run outermost-first; a listener that does not call `next()` vetoes the
	* rest of the chain, including the built-in behavior.
	*
	* @param args — optional `this`, the event name, listener arguments, then `next`.
	* @returns the outermost listener's return value.
	*/
	waterfall(...args) {
		const [thisArg, hooks] = this._resolve("waterfall", args);
		const inner = args.pop();
		let index = 0;
		const dispatch = () => {
			while (hooks[index]?.removed) index++;
			const hook = hooks[index++];
			if (!hook) return inner();
			let called = false;
			const next = () => {
				if (called) throw new Error("next() called multiple times");
				called = true;
				return dispatch();
			};
			return Reflect.apply(hook.callback, thisArg, [...args, next]);
		};
		return dispatch();
	}
	register(label, name$1, callback, options) {
		const method = options.prepend ? "unshift" : "push";
		return this.ctx.fiber.effect(() => {
			const hooks = this._hooks[name$1] ??= [];
			const hook = {
				ctx: this.ctx,
				callback,
				...options
			};
			hooks[method](hook);
			return () => this.unregister(name$1, hook);
		}, label);
	}
	unregister(name$1, hook) {
		hook.removed = true;
		const hooks = this._hooks[name$1];
		if (!hooks) return;
		const index = hooks.indexOf(hook);
		if (index >= 0) {
			hooks.splice(index, 1);
			if (!hooks.length) delete this._hooks[name$1];
			return true;
		}
	}
	/**
	* Register an event listener owned by the current fiber.
	*
	* The listener is removed automatically when the fiber unloads. Throws
	* `CordisError('INACTIVE_EFFECT')` if the fiber is already disposed.
	*
	* @param name — the event name to listen for.
	* @param listener — called with the dispatch arguments.
	* @param options — listener options; a boolean is shorthand for `prepend`.
	* @returns a disposer removing the listener; `true` if it was still registered.
	*/
	on(name$1, listener, options) {
		if (typeof options !== "object") options = { prepend: options };
		this.ctx.fiber.assertActive();
		listener = this.ctx.reflect.bind(listener);
		const result = this.bail(this.ctx, "internal/listener", name$1, listener, options);
		if (result) return result;
		const label = `ctx.on(${typeof name$1 === "string" ? JSON.stringify(name$1) : name$1.toString()})`;
		return this.register(label, name$1, listener, options);
	}
	/**
	* Register an event listener that disposes itself after the first call.
	*
	* @param name — the event name to listen for.
	* @param listener — called at most once with the dispatch arguments.
	* @param options — listener options; a boolean is shorthand for `prepend`.
	* @returns a disposer removing the listener; `true` if it was still registered.
	*/
	once(name$1, listener, options) {
		const dispose = this.on(name$1, function(...args) {
			dispose();
			return listener.apply(this, args);
		}, options);
		return dispose;
	}
};
function enhanceAccessError(placeholder) {
	const error = new Error(placeholder.message);
	const lines = error.stack.split("\n");
	lines.splice(0, 3, `Error: ${error.message}`);
	error.stack = lines.join("\n");
	return error;
}
function createAccessError(message) {
	const error = Object.create(Error.prototype);
	error.message = message;
	return error;
}
const RESERVED_WORDS = ["prototype", "then"];
function isSpecialProperty(prop) {
	return typeof prop === "symbol" || RESERVED_WORDS.includes(prop) || parseInt(prop).toString() === prop || prop.startsWith("_");
}
/**
* Resolve an access to service `name` from the def site `ctx` by walking up its fibers.
*
* - `{ impl }`: a fiber provides the impl itself in the same isolation.
* - `{ fiber, impl }`: the impl comes from the committed view of `fiber`.
* - `{ fiber }`: `fiber` declares the service but is inactive.
* - `undefined`: no fiber declares the service, or the walk reaches a context that isolates `name` again.
*
* @param ctx — the def-site context of the access.
* @param name — the service name being accessed.
* @returns the fiber whose `inject` admits the access and the impl the access reaches, or `undefined`.
*/
function locate(ctx, name$1) {
	const key = ctx[symbols.isolate][name$1];
	let table = ctx[symbols.isolate];
	let fiber = ctx.fiber;
	while (true) {
		let impl;
		for (const provision of fiber.provisions) if (provision.name === name$1 && provision.ctx[symbols.isolate][name$1] === key) impl = provision;
		if (impl) return { impl };
		while (table !== fiber.ctx[symbols.isolate]) {
			if (!table || Object.hasOwn(table, name$1)) return;
			table = Object.getPrototypeOf(table);
		}
		impl = fiber.committed?.[name$1];
		if (impl || name$1 in fiber.inject) return {
			fiber,
			impl
		};
		if (!fiber.runtime) return;
		fiber = fiber.parent.fiber;
	}
}
/**
* Reflection and service-resolution layer installed as `ctx.reflect`.
*
* This service powers the context proxy, service registration, accessors, and
* the mixins that expose core service methods directly on `ctx`.
*/
var ReflectService = class {
	ctx;
	/** Proxy traps implementing service resolution for every context object. */
	static handler = {
		get: (target, prop, ctx) => {
			if (isSpecialProperty(prop)) return Reflect.get(target, prop, ctx);
			if (Reflect.has(target, prop)) return getTraceable(ctx, Reflect.get(target, prop, ctx));
			const error = createAccessError(`cannot get property "${prop}" without inject`);
			try {
				const def = target.reflect.props[prop];
				if (def?.type === "accessor") return def.get.call(ctx, ctx[symbols.receiver], error);
				const defSite = ctx[symbols.shadow] ?? ctx;
				if (!defSite.fiber.runtime) return ctx.reflect.get(prop, false);
				return ctx.events.waterfall("internal/get", ctx, prop, error, () => {
					const result = locate(defSite, prop);
					if (!result) throw error;
					if (result.impl) return getTraceable(ctx, result.impl.value);
					error.message = `cannot get required service "${prop}" in inactive context`;
					throw error;
				});
			} catch (e) {
				throw e === error ? enhanceAccessError(e) : e;
			}
		},
		set: (target, prop, value, ctx) => {
			if (isSpecialProperty(prop)) return Reflect.set(target, prop, value, ctx);
			const error = createAccessError(`cannot set property "${prop}" without provide`);
			const def = target.reflect.props[prop];
			if (!def) {
				if (!ctx.fiber.runtime) return Reflect.set(target, prop, value, ctx);
				throw enhanceAccessError(error);
			}
			try {
				if (def.type === "accessor") {
					if (!def.set) return false;
					return def.set.call(ctx, value, ctx[symbols.receiver], error);
				}
				return ctx.events.waterfall("internal/set", ctx, prop, value, error, () => {
					return ctx.reflect.set(prop, value, error);
				});
			} catch (e) {
				throw e === error ? enhanceAccessError(e) : e;
			}
		},
		has: (target, prop) => {
			if (isSpecialProperty(prop)) return Reflect.has(target, prop);
			if (Reflect.has(target, prop)) return true;
			return !!target.reflect.props[prop];
		}
	};
	/** Service implementations, keyed by isolation label. */
	store = Object.create(null);
	/** Declared context properties (services and accessors), by name. */
	props = Object.create(null);
	_implCounter = 0;
	constructor(ctx) {
		this.ctx = ctx;
		defineProperty(this, symbols.tracker, {
			property: "ctx",
			noShadow: true
		});
		this.mixin("reflect", [
			"get",
			"set",
			"provide",
			"accessor",
			"mixin"
		]);
		this.mixin("fiber", ["runtime", "effect"]);
		this.mixin("registry", ["inject", "plugin"]);
		this.mixin("events", [
			"on",
			"once",
			"parallel",
			"emit",
			"serial",
			"bail",
			"waterfall"
		]);
	}
	/**
	* Read a service from the store without the inject requirement.
	*
	* @param name — the service name.
	* @param strict — when `true`, only return implementations whose providing
	* fiber is currently active.
	* @returns the service value, or `undefined` when not (yet) provided.
	*/
	get(name$1, strict = true) {
		return getTraceable(this.ctx, this._getImpl(name$1, strict)?.value);
	}
	_getImpl(name$1, strict = true) {
		const key = this.ctx[symbols.isolate][name$1];
		const impl = key && this.store[key];
		if (!impl) return;
		if (strict && impl.ctx.fiber.state !== 2) return;
		return impl;
	}
	/**
	* Overwrite a provided service's value.
	*
	* @param name — the service name.
	* @param value — the new service value.
	* @param error — the context proxy's stack-less access-failure placeholder; unused.
	* @returns `true` on success.
	* @throws when `name` was never provided, or was provided by another fiber.
	*/
	set(name$1, value, error) {
		const key = this.ctx[symbols.isolate][name$1];
		const impl = this.store[key];
		if (!impl) throw new Error(`cannot set property "${name$1}" without provide`);
		if (impl.ctx.fiber !== this.ctx.fiber) throw new Error(`cannot set property "${name$1}" in multiple fibers`);
		impl.value = value;
		return true;
	}
	/**
	* Register a service implementation owned by the current fiber.
	*
	* See the `ctx.provide()` overload above for the full contract.
	*
	* @param name — the service name.
	* @param value — the service value.
	* @param check — optional availability predicate for dependents.
	* @returns a disposer that unregisters the service.
	*/
	provide(name$1, value, check) {
		return this.ctx.fiber.effect(() => {
			if (!this.props[name$1]) this.props[name$1] ??= { type: "service" };
			else if (this.props[name$1].type !== "service") throw new Error(`property "${name$1}" is already declared as ${this.props[name$1].type}`);
			this.props[name$1] = { type: "service" };
			this.ctx[symbols.root][symbols.isolate][name$1] ??= Symbol(name$1);
			const key = this.ctx[symbols.isolate][name$1];
			const impl = {
				uid: ++this._implCounter,
				name: name$1,
				value,
				ctx: this.ctx,
				check,
				isolate: key,
				dependents: /* @__PURE__ */ new Set()
			};
			if (this.store[key]) throw new Error(`service "${name$1}" has been registered at <${this.store[key].ctx.fiber.name}>`);
			this.store[key] = impl;
			this.ctx.fiber.provisions.add(impl);
			if (this.ctx.fiber.state === 2) this.notify([name$1]);
			return async () => {
				if (this.store[impl.isolate] === impl) delete this.store[impl.isolate];
				this.ctx.isolate(name$1, impl.isolate).reflect.notify([name$1]);
				await new Promise((resolve) => {
					impl.release = resolve;
					if (!impl.dependents.size) resolve();
				});
				impl.release = void 0;
				this.ctx.fiber.provisions.delete(impl);
			};
		}, `ctx.provide(${JSON.stringify(name$1)})`);
	}
	/**
	* Re-evaluate every fiber that requires one of the given services.
	*
	* @param names — the service names that changed.
	* @param filter — restricts notification to matching isolation scopes.
	*/
	notify(names, filter = (ctx, name$1) => ctx[symbols.isolate][name$1] === this.ctx[symbols.isolate][name$1]) {
		for (const runtime of this.ctx.registry.values()) for (const fiber of runtime.fibers) {
			let hasUpdate = false;
			for (const name$1 of names) {
				if (!(name$1 in fiber.inject)) continue;
				if (!filter(fiber.ctx, name$1)) continue;
				hasUpdate = true;
				fiber._checkImpl(name$1);
			}
			if (!hasUpdate) continue;
			fiber._refresh();
		}
		for (const name$1 of names) {
			const self = Object.create(this.ctx);
			self[symbols.filter] = (target) => filter(target, name$1);
			this.ctx.events.emit(self, "internal/service", name$1, this._getImpl(name$1, false)?.value);
		}
	}
	/**
	* Define a computed context property backed by get/set hooks.
	*
	* @param name — the context property name.
	* @param options — the `get` hook and optional `set` hook.
	* @returns a disposer that removes the accessor.
	*/
	accessor(name$1, options) {
		return this.ctx.fiber.effect(() => {
			if (name$1 in this.props) throw new Error(`property "${name$1}" is already declared as ${this.props[name$1].type}`);
			this.props[name$1] = {
				type: "accessor",
				...options
			};
			return () => delete this.props[name$1];
		}, `ctx.accessor(${JSON.stringify(name$1)})`);
	}
	/**
	* Expose selected members of a service directly on `ctx`.
	*
	* See the `ctx.mixin()` overload above for the full contract.
	*
	* @param source — a context property name or a source object.
	* @param mixins — keys to forward, or a source-key → ctx-key map.
	* @returns a disposer that removes all created accessors.
	*/
	mixin(source, mixins) {
		const self = this;
		return this.ctx.fiber.effect(function* () {
			const entries = Array.isArray(mixins) ? mixins.map((key) => [key, key]) : Object.entries(mixins);
			const getTarget = (ctx, error) => {
				return ctx[source];
			};
			for (const [key, value] of entries) yield self.accessor(value, {
				get(receiver, error) {
					const service = getTarget(this, error);
					if (isNullable(service)) return service;
					const mixin = receiver ? withProps(receiver, service) : service;
					const value$1 = Reflect.get(service, key, mixin);
					if (typeof value$1 !== "function") return value$1;
					return value$1.bind(mixin ?? service);
				},
				set(value$1, receiver, error) {
					const service = getTarget(this, error);
					const mixin = receiver ? withProps(receiver, service) : service;
					return Reflect.set(service, key, value$1, mixin);
				}
			});
		}, `ctx.mixin(${JSON.stringify(source)})`);
	}
	/**
	* Attach this context's tracing wrapper to a value.
	*
	* @param value — the value to wrap.
	* @returns the traceable wrapper (or the value itself when not applicable).
	*/
	trace(value) {
		return getTraceable(this.ctx, value);
	}
	/**
	* Wrap a callback so calls trace `this` and arguments to this context.
	*
	* @param callback — the function to wrap.
	* @returns a proxy delegating to `callback` with traced values.
	*/
	bind(callback) {
		return new Proxy(callback, {
			apply: (target, thisArg, args) => {
				return Reflect.apply(target, this.trace(thisArg), args.map((arg) => this.trace(arg)));
			},
			construct: (target, args, newTarget) => {
				return Reflect.construct(target, args.map((arg) => this.trace(arg)), newTarget);
			}
		});
	}
};
/**
* Base class for services that expose a named API on `ctx`.
*
* Subclasses call `super(ctx, name)` from their constructor. The service is
* registered immediately and is automatically removed with the owning fiber.
*/
var Service = class Service$1 {
	ctx;
	/** Symbol key of an instance method run after construction (class plugins). */
	static init = symbols.init;
	/** Symbol key of the availability predicate passed to `ctx.provide()`. */
	static check = symbols.check;
	/** Symbol key of the call body making a service callable (e.g. `ctx.logger()`). */
	static invoke = symbols.invoke;
	/** Symbol key of the phantom intercept-metadata type parameter. */
	static metadata = symbols.metadata;
	/** Symbol key of the helper deriving an extended service instance. */
	static extend = symbols.extend;
	/** Symbol key of the tracker metadata used for context tracing. */
	static tracker = symbols.tracker;
	/** Symbol key of the intercept-metadata merge hook below. */
	static mergeIntercept = symbols.mergeIntercept;
	/** Symbol key of the intercept-metadata resolution helper below. */
	static resolveIntercept = symbols.resolveIntercept;
	/** The service name this instance is registered under. */
	name;
	/**
	* Register this instance as `name` in the current context.
	*
	* Calls `ctx.reflect.provide(name, this, this[Service.check])`, so the
	* service is unregistered automatically when the owning fiber unloads.
	* Services with a `[Service.invoke]` body return a callable instance.
	*
	* @param ctx — the context to register in (stored as `this.ctx`).
	* @param name — the service name; defaults to the static `provide` field.
	*/
	constructor(ctx, name$1) {
		this.ctx = ctx;
		name$1 ??= this.constructor["provide"];
		let self = this;
		const tracker = {
			associate: name$1,
			property: "ctx"
		};
		if (self[symbols.invoke]) self = createCallable(name$1, joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker);
		self.ctx = ctx;
		self.name = name$1;
		defineProperty(self, symbols.tracker, tracker);
		self.ctx.reflect.provide(name$1, self, this[symbols.check]);
		return self;
	}
	[symbols.filter](ctx) {
		return ctx[symbols.isolate][this.name] === this.ctx[symbols.isolate][this.name];
	}
	[symbols.extend](props) {
		let self;
		if (this[Service$1.invoke]) self = createCallable(this.name, this, this[symbols.tracker]);
		else self = Object.create(this);
		return Object.assign(self, props);
	}
	/**
	* Merge intercept metadata values, lowest precedence first.
	*
	* Override to customize merging; the default is a shallow `Object.assign`.
	*
	* @param values — the metadata values in increasing precedence.
	* @returns the merged metadata.
	*/
	[symbols.mergeIntercept](...values) {
		return Object.assign({}, ...values);
	}
	/**
	* Resolve the intercept metadata visible to the current caller.
	*
	* The metadata injected by the fiber that admits the access applies first,
	* then intercepts added by ancestor contexts, closest to the root first.
	* The values are combined with `[Service.mergeIntercept]`.
	*
	* @returns the merged metadata.
	*/
	[symbols.resolveIntercept]() {
		const values = [];
		let intercept = this.ctx[Context.intercept];
		while (this.name in intercept) {
			if (Object.hasOwn(intercept, this.name)) values.unshift(intercept[this.name]);
			intercept = Object.getPrototypeOf(intercept);
		}
		const value = locate(this[symbols.caller] ?? this.ctx, this.name)?.fiber?.inject[this.name];
		if (!isNullable(value)) values.unshift(value);
		return (this[symbols.mergeIntercept] ?? Service$1.prototype[symbols.mergeIntercept]).apply(this, values);
	}
	static [Symbol.hasInstance](instance) {
		if (!instance) return false;
		let constructor = instance.constructor;
		while (constructor) {
			constructor = constructor.prototype?.constructor;
			if (constructor === this) return true;
			constructor &&= Object.getPrototypeOf(constructor);
		}
		return false;
	}
};
/** Built-in placeholder formatters used by `Logger.format()`. */
const defaultFormatters = {
	s: (value) => String(value),
	d: (value) => Math.trunc(Number(value)),
	i: (value) => Math.trunc(Number(value)),
	f: (value) => Number(value),
	o: (value) => JSON.stringify(value),
	O: (value) => JSON.stringify(value),
	c: () => "",
	C: (value, exporter, message) => {
		return Logger.color(exporter, Logger.code(message.name, exporter.colors), value);
	}
};
function isAggregateError(error) {
	return error instanceof Error && Array.isArray(error["errors"]);
}
/** Logger facade for one named subsystem. */
var Logger = class {
	service;
	static color(exporter, code, value, decoration = "") {
		if (!exporter.colors) return "" + value;
		return `\u001b[3${code < 8 ? code : "8;5;" + code}${exporter.colors >= 2 ? decoration : ""}m${value}\u001b[0m`;
	}
	static code(name$1, level) {
		let hash = 0;
		for (let i = 0; i < name$1.length; i++) {
			hash = (hash << 3) - hash + name$1.charCodeAt(i) + 13;
			hash |= 0;
		}
		const colors = !level ? [] : level >= 2 ? c256 : c16;
		return colors[Math.abs(hash) % colors.length];
	}
	static format(exporter, message) {
		const args = message.args.slice();
		if (args[0] instanceof Error) {
			args[0] = args[0].stack || args[0].message;
			args.unshift("%s");
		} else if (typeof args[0] !== "string") args.unshift("%o");
		let format = args.shift();
		format = format.replace(/%([a-zA-Z%])/g, (match, char) => {
			if (match === "%%") return "%";
			const formatter = exporter.formatters?.[char] ?? defaultFormatters[char];
			if (typeof formatter === "function") return formatter(args.shift(), exporter, message);
			return match;
		});
		const oFormatter = exporter.formatters?.o ?? defaultFormatters.o;
		for (let arg of args) {
			if (typeof arg === "object" && arg) arg = oFormatter(arg, exporter, message);
			format += " " + arg;
		}
		const { maxLength = 10240 } = exporter;
		return format.split(/\r?\n/g).map((line) => {
			return line.slice(0, maxLength) + (line.length > maxLength ? "..." : "");
		}).join("\n");
	}
	constructor(options, service) {
		this.service = service;
		Object.assign(this, options);
		this.error = this._method("error", 0);
		this.info = this._method("info", 2);
		this.warn = this._method("warn", 1);
		this.debug = this._method("debug", 3);
	}
	_method(type, level) {
		return (...args) => {
			if (args.length === 1 && args[0] instanceof Error) {
				if (args[0].cause) this[type](args[0].cause);
				else if (isAggregateError(args[0]) && args[0].errors.length) {
					args[0].errors.forEach((error) => this[type](error));
					return;
				}
			}
			const sn = ++this.service._snMessage;
			const ts = Date.now();
			for (const exporter of this.service.exporters.values()) {
				if ((exporter.levels?.[this.name] ?? exporter.levels?.default ?? this.level ?? 2) < level) continue;
				const message = {
					sn,
					ts,
					type,
					level,
					name: this.name,
					...this.meta,
					args
				};
				exporter.export(message);
			}
		};
	}
};
/** ANSI 16-color palette indexes used for logger name coloring. */
const c16 = [
	6,
	2,
	3,
	4,
	5,
	1
];
/** ANSI 256-color palette indexes used for logger name coloring. */
const c256 = [
	20,
	21,
	26,
	27,
	32,
	33,
	38,
	39,
	40,
	41,
	42,
	43,
	44,
	45,
	56,
	57,
	62,
	63,
	68,
	69,
	74,
	75,
	76,
	77,
	78,
	79,
	80,
	81,
	92,
	93,
	98,
	99,
	112,
	113,
	129,
	134,
	135,
	148,
	149,
	160,
	161,
	162,
	163,
	164,
	165,
	166,
	167,
	168,
	169,
	170,
	171,
	172,
	173,
	178,
	179,
	184,
	185,
	196,
	197,
	198,
	199,
	200,
	201,
	202,
	203,
	204,
	205,
	206,
	207,
	208,
	209,
	214,
	215,
	220,
	221
];
/**
* Built-in logging service.
*
* Call `ctx.logger()` to create a named logger, or call `ctx.logger.info()`
* directly to log with the current fiber-derived name.
*/
var LoggerService = class LoggerService$1 {
	bufferSize = 1e3;
	buffer = [];
	ctx;
	_snMessage = 0;
	_snExporter = 0;
	exporters = /* @__PURE__ */ new Map();
	constructor(ctx) {
		const tracker = {
			property: "ctx",
			noShadow: true
		};
		const self = createCallable("logger", joinPrototype(Object.getPrototypeOf(this), Function.prototype), tracker);
		Object.assign(self, this);
		self.ctx = ctx;
		defineProperty(self, symbols.tracker, tracker);
		self.exporter({
			colors: 3,
			export: (message) => {
				self.buffer.push(message);
				const overflow = self.buffer.length - self.bufferSize;
				if (overflow === 1) self.buffer.shift();
				else if (overflow > 1) self.buffer.splice(0, overflow);
			}
		});
		return self;
	}
	/**
	* Register an exporter and dispose it with the current fiber.
	*
	* @param exporter — the sink that receives structured log messages.
	* @returns a disposer that removes the exporter.
	*/
	exporter(exporter) {
		return this.ctx.effect(() => {
			const id = ++this._snExporter;
			this.exporters.set(id, exporter);
			return () => this.exporters.delete(id);
		}, "ctx.logger.exporter()");
	}
	[symbols.invoke](name$1) {
		const caller = this[symbols.caller];
		const config = Service.prototype[Service.resolveIntercept].call(this);
		const fiber = (caller ?? this.ctx).fiber;
		name$1 ??= config.name;
		name$1 ??= hyphenate(fiber.name);
		return new Logger({
			name: name$1,
			level: config.level,
			meta: { fiber: new WeakRef(fiber) }
		}, this);
	}
	static {
		for (const type of [
			"error",
			"info",
			"warn",
			"debug"
		]) LoggerService$1.prototype[type] = function(...args) {
			return this()[type](...args);
		};
	}
};
function isApplicable(object) {
	return object && typeof object === "object" && typeof object.apply === "function";
}
/**
* Decorator for declaring service dependencies on classes or class methods.
*
* On classes it contributes to the plugin's static `inject` map. On methods it
* delays the method call until the declared services are available.
*/
/**
* @param name — the required service name.
* @param config — optional intercept metadata injected for that service.
* @returns the class or method decorator.
*/
function Inject(name$1, config) {
	return function(value, decorator) {
		if (decorator.kind === "class") {
			if (!Object.hasOwn(value, "inject")) {
				defineProperty(value, "inject", Object.create(Object.getPrototypeOf(value).inject ?? null));
				defineProperty(value.inject, symbols.checkProto, true);
			}
			value.inject[name$1] = config;
		} else if (decorator.kind === "method") {
			const inject$1 = (value[symbols.decorator] ??= {}).inject ??= Object.create(null);
			inject$1[name$1] = config;
			decorator.addInitializer(function() {
				const property$1 = this[symbols.tracker]?.property;
				(this[symbols.initHooks] ??= []).push(() => {
					this.ctx.inject(inject$1, (ctx) => {
						return value.call(property$1 ? withProps(this, { [property$1]: ctx }) : this);
					});
				});
			});
		} else throw new Error("@Inject() can only be used on class or class methods");
	};
}
/** Utilities for normalizing plugin dependency declarations. */
(function(Inject$1) {
	/**
	* Convert array/object/class-inherited inject metadata into a plain map.
	*
	* @param inject — the declaration to normalize; `null`/`undefined` add nothing.
	* @param result — the map to fill (service name → intercept config or `null`).
	* @returns `result`.
	*/
	function resolve(inject$1, result = Object.create(null)) {
		if (!inject$1) return result;
		if (Array.isArray(inject$1)) for (const name$1 of inject$1) result[name$1] = null;
		else if (Reflect.has(inject$1, symbols.checkProto)) {
			Object.assign(result, resolve(Object.getPrototypeOf(inject$1)));
			for (const name$1 of Object.keys(inject$1)) result[name$1] = inject$1[name$1] ?? null;
		} else for (const name$1 of Object.keys(inject$1)) result[name$1] = inject$1[name$1] ?? null;
		return result;
	}
	Inject$1.resolve = resolve;
})(Inject || (Inject = {}));
/**
* Plugin registry installed as `ctx.registry` and mixed into every context.
*
* It normalizes plugin shapes, tracks plugin runtimes, starts fibers, and
* exposes map-like inspection over active plugin callbacks.
*/
var RegistryService = class {
	ctx;
	_counter = 0;
	_internal = /* @__PURE__ */ new Map();
	constructor(ctx) {
		this.ctx = ctx;
		defineProperty(this, symbols.tracker, {
			property: "ctx",
			noShadow: true
		});
	}
	/** Allocate the next fiber uid (increments on every read). */
	get counter() {
		return ++this._counter;
	}
	/** Number of registered plugin runtimes. */
	get size() {
		return this._internal.size;
	}
	/**
	* Resolve a supported plugin shape to its executable callback.
	*
	* @param plugin — a function, class, or `{ apply }` object plugin.
	* @returns the callback identifying the plugin, or `undefined` if invalid.
	*/
	resolve(plugin) {
		try {
			if (typeof plugin === "function") return plugin;
			if (isApplicable(plugin)) return plugin.apply;
		} catch {}
	}
	/**
	* Look up the runtime record for a plugin.
	*
	* @param plugin — any supported plugin shape.
	* @returns the runtime, or `undefined` when the plugin is not registered.
	*/
	get(plugin) {
		const key = this.resolve(plugin);
		return key && this._internal.get(key);
	}
	/**
	* Check whether a plugin has a registered runtime.
	*
	* @param plugin — any supported plugin shape.
	* @returns `true` when at least one fiber of the plugin exists.
	*/
	has(plugin) {
		const key = this.resolve(plugin);
		return !!key && this._internal.has(key);
	}
	/**
	* Dispose every running fiber for a plugin and remove its runtime record.
	*
	* @param plugin — any supported plugin shape.
	* @returns the removed runtime, or `undefined` when none was registered.
	*/
	delete(plugin) {
		const key = this.resolve(plugin);
		const runtime = key && this._internal.get(key);
		if (!runtime) return;
		this._internal.delete(key);
		for (const fiber of runtime.fibers) fiber.dispose();
		return runtime;
	}
	/** Iterate the registered plugin callbacks. */
	keys() {
		return this._internal.keys();
	}
	/** Iterate the registered plugin runtimes. */
	values() {
		return this._internal.values();
	}
	/** Iterate `[callback, runtime]` pairs. */
	entries() {
		return this._internal.entries();
	}
	/**
	* Visit every registered runtime.
	*
	* @param callback — receives each runtime and its identifying callback.
	*/
	forEach(callback) {
		return this._internal.forEach(callback);
	}
	/**
	* Start a callback once the requested dependencies are available.
	*
	* @param inject — required services, as an array or a name → config map.
	* @param callback — plugin body called with `(ctx, config)`.
	* @returns the fiber; awaiting it settles once loading finished.
	*/
	inject(inject$1, callback) {
		return this.plugin({
			inject: inject$1,
			apply: callback,
			name: callback.name
		});
	}
	/**
	* Start a plugin in the current context and return its fiber.
	*
	* Creates (or reuses) the plugin's runtime record, then starts a new fiber
	* under the current context. Throws if `plugin` is not a supported shape or
	* if the current fiber is already disposed.
	*
	* @param plugin — a function, class, or `{ apply }` object plugin.
	* @param config — the plugin config, validated against its `Config` schema.
	* @param getOuterStack — captures the caller stack for effect diagnostics.
	* @returns the fiber; awaiting it settles once loading finished.
	*/
	plugin(plugin, config, getOuterStack = buildOuterStack()) {
		const callback = this.resolve(plugin);
		if (!callback) throw new Error("invalid plugin, expect function or object with an \"apply\" method, received " + typeof plugin);
		this.ctx.fiber.assertActive();
		let runtime = this._internal.get(callback);
		if (!runtime) {
			let name$1 = plugin.name;
			if (name$1 === "apply") name$1 = void 0;
			runtime = {
				name: name$1,
				callback,
				fibers: new DisposableList(),
				Config: plugin.Config
			};
			this._internal.set(callback, runtime);
		}
		const fiber = new Fiber(this.ctx, config, Inject.resolve(plugin.inject), runtime, getOuterStack);
		const wrapped = Object.create(fiber);
		wrapped.then = (onFulfilled, onRejected) => {
			return fiber.await().then(onFulfilled, onRejected);
		};
		return wrapped;
	}
};
/**
* Root and child dependency containers for Cordis plugins.
*
* A context is a proxy: normal property reads go through the service resolver,
* while `extend()`, `isolate()`, and `intercept()` create scoped child
* contexts without mutating their parent.
*/
var Context = class Context$1 {
	/** Symbol key of the root context: `ctx[Context.root]` is the application's root context, shared by every child context. */
	static root = symbols.root;
	/** Symbol key under which a disposer exposes its {@link EffectMeta} diagnostics tree. */
	static effect = symbols.effect;
	/** Symbol key for a context's listener filter, consulted on every event dispatch. */
	static filter = symbols.filter;
	/** Symbol key of the isolation map: `ctx[Context.isolate]` maps each service name to its scope label. */
	static isolate = symbols.isolate;
	/** Symbol key of the intercept map: `ctx[Context.intercept]` maps each service name to its intercept metadata. */
	static intercept = symbols.intercept;
	/**
	* Returns true for Cordis context proxies and context prototypes.
	*
	* Works across realms and across multiple copies of cordis, because the
	* brand is keyed by a global symbol rather than by `instanceof`.
	*
	* @param value — the value to test.
	* @returns `true` if `value` is a Cordis context, narrowing its type.
	*/
	static is(value) {
		return !!value?.[Context$1.is];
	}
	static {
		Context$1.is[Symbol.toPrimitive] = () => Symbol.for("cordis.is");
		Context$1.prototype[Context$1.is] = true;
	}
	/** Create the root context and install the built-in services. */
	constructor() {
		this[symbols.isolate] = Object.create(null);
		this[symbols.intercept] = Object.create(null);
		const self = new Proxy(this, ReflectService.handler);
		this[symbols.root] = self;
		this.baseUrl = void 0;
		this.fiber = new Fiber(self, {}, Object.create(null), null, () => []);
		this.reflect = new ReflectService(self);
		this.registry = new RegistryService(self);
		this.events = new EventsService(self);
		this.logger = new LoggerService(self);
		this.fiber._disposables.clear();
		return self;
	}
	[Symbol.for("nodejs.util.inspect.custom")]() {
		return `Context <${this.fiber.name}>`;
	}
	/**
	* Create a child context with extra metadata on top of the current scope.
	*
	* The child prototypally inherits every property of this context; own
	* properties of `meta` shadow the inherited ones. The parent is not mutated.
	*
	* @param meta — own properties (including symbol keys) to define on the child.
	* @returns a child context inheriting from this one.
	*/
	extend(meta = {}) {
		const shadow = Reflect.getOwnPropertyDescriptor(this, symbols.shadow)?.value;
		const self = Object.create(getTraceable(this, this));
		for (const prop of Reflect.ownKeys(meta)) Object.defineProperty(self, prop, Reflect.getOwnPropertyDescriptor(meta, prop));
		if (!shadow) return self;
		return Object.assign(Object.create(self), { [symbols.shadow]: shadow });
	}
	/**
	* Create a child context with an independent service scope for `name`.
	*
	* Below the returned context, reads and writes of the service `name`
	* resolve against the new label instead of the parent's, so a different
	* implementation can be provided without affecting the parent scope.
	* Passing the same `label` to two `isolate()` calls joins their scopes.
	* The returned context and plugins started below it never fall back to the
	* enclosing plugin's injected `name`, even when `label` equals the parent's
	* label; until a provider in the new scope supplies `name`, reading it throws.
	*
	* @param name — the service name to isolate.
	* @param label — scope label to join; defaults to a fresh unique symbol.
	* @returns a child context whose `name` service resolves in the new scope.
	*/
	isolate(name$1, label) {
		const shadow = Object.create(this[symbols.isolate]);
		shadow[name$1] = label ?? Symbol(name$1);
		return this.extend({ [symbols.isolate]: shadow });
	}
	intercept(name$1, config) {
		const intercept = Object.create(this[symbols.intercept]);
		intercept[name$1] = config;
		return this.extend({ [symbols.intercept]: intercept });
	}
};

//#endregion
//#region node_modules/@deepseek-ai/schemastery/lib/index.mjs
const kSchema = Symbol.for("schemastery");
const kValidationError = Symbol.for("ValidationError");
globalThis.__schemastery_index__ ??= 0;
globalThis.__schemastery_refs__ = void 0;
var ValidationError = class extends TypeError {
	options;
	name = "ValidationError";
	constructor(message, options) {
		let prefix = "$";
		for (const segment of options.path || []) if (typeof segment === "string") prefix += "." + segment;
		else if (typeof segment === "number") prefix += "[" + segment + "]";
		else if (typeof segment === "symbol") prefix += `[Symbol(${segment.toString()})]`;
		if (prefix.startsWith(".")) prefix = prefix.slice(1);
		super((prefix === "$" ? "" : `${prefix} `) + message);
		this.options = options;
	}
	static is(error) {
		return !!error?.[kValidationError];
	}
};
Object.defineProperty(ValidationError.prototype, kValidationError, { value: true });
const Schema = function(options) {
	const schema = function(data, options$1 = {}) {
		return Schema.resolve(data, schema, options$1)[0];
	};
	if (options.refs) {
		const refs = mapValues(options.refs, (options$1) => new Schema(options$1));
		const getRef = (uid) => refs[uid];
		for (const key in refs) {
			const options$1 = refs[key];
			options$1.sKey = getRef(options$1.sKey);
			options$1.inner = getRef(options$1.inner);
			options$1.list = options$1.list && options$1.list.map(getRef);
			options$1.dict = options$1.dict && mapValues(options$1.dict, getRef);
		}
		return refs[options.uid];
	}
	Object.assign(schema, options);
	if (typeof schema.callback === "string") try {
		schema.callback = new Function("return " + schema.callback)();
	} catch {}
	Object.defineProperty(schema, "uid", { value: globalThis.__schemastery_index__++ });
	Object.setPrototypeOf(schema, Schema.prototype);
	schema.meta ||= {};
	schema.toString = schema.toString.bind(schema);
	return schema;
};
Schema.prototype = Object.create(Function.prototype);
Schema.prototype[kSchema] = true;
Object.defineProperty(Schema.prototype, "~standard", { get() {
	return {
		version: 1,
		vendor: "schemastery",
		validate: (value) => {
			try {
				return { value: Schema.resolve(value, this, {})[0] };
			} catch (error) {
				if (ValidationError.is(error)) return { issues: [{
					message: error.message,
					path: error.options.path
				}] };
				throw error;
			}
		}
	};
} });
Schema.ValidationError = ValidationError;
Schema.prototype.toJSON = function toJSON() {
	if (globalThis.__schemastery_refs__) {
		globalThis.__schemastery_refs__[this.uid] ??= JSON.parse(JSON.stringify({ ...this }));
		return this.uid;
	}
	globalThis.__schemastery_refs__ = { [this.uid]: { ...this } };
	globalThis.__schemastery_refs__[this.uid] = JSON.parse(JSON.stringify({ ...this }));
	const result = {
		uid: this.uid,
		refs: globalThis.__schemastery_refs__
	};
	globalThis.__schemastery_refs__ = void 0;
	return result;
};
Schema.prototype.set = function set(key, value) {
	this.dict[key] = value;
	return this;
};
Schema.prototype.push = function push(value) {
	this.list.push(value);
	return this;
};
function mergeDesc(original, messages) {
	const result = typeof original === "string" ? { "": original } : { ...original };
	for (const locale in messages) {
		const value = messages[locale];
		if (value?.$description || value?.$desc) result[locale] = value.$description || value.$desc;
		else if (typeof value === "string") result[locale] = value;
	}
	return result;
}
function getInner(value) {
	return value?.$value ?? value?.$inner;
}
function extractKeys(data) {
	return filterKeys(data ?? {}, (key) => !key.startsWith("$"));
}
Schema.prototype.i18n = function i18n(messages) {
	const schema = Schema(this);
	const desc = mergeDesc(schema.meta.description, messages);
	if (Object.keys(desc).length) schema.meta.description = desc;
	if (schema.dict) schema.dict = mapValues(schema.dict, (inner, key) => {
		return inner.i18n(mapValues(messages, (data) => getInner(data)?.[key] ?? data?.[key]));
	});
	if (schema.list) schema.list = schema.list.map((inner, index) => {
		return inner.i18n(mapValues(messages, (data = {}) => {
			if (Array.isArray(getInner(data))) return getInner(data)[index];
			if (Array.isArray(data)) return data[index];
			return extractKeys(data);
		}));
	});
	if (schema.inner) schema.inner = schema.inner.i18n(mapValues(messages, (data) => {
		if (getInner(data)) return getInner(data);
		return extractKeys(data);
	}));
	if (schema.sKey) schema.sKey = schema.sKey.i18n(mapValues(messages, (data) => data?.$key));
	return schema;
};
Schema.prototype.extra = function extra(key, value) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		[key]: value
	};
	return schema;
};
for (const key of [
	"required",
	"disabled",
	"collapse",
	"hidden",
	"loose"
]) Object.assign(Schema.prototype, { [key](value = true) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		[key]: value
	};
	return schema;
} });
Schema.prototype.deprecated = function deprecated() {
	const schema = Schema(this);
	schema.meta.badges ||= [];
	schema.meta.badges.push({
		text: "deprecated",
		type: "danger"
	});
	return schema;
};
Schema.prototype.experimental = function experimental() {
	const schema = Schema(this);
	schema.meta.badges ||= [];
	schema.meta.badges.push({
		text: "experimental",
		type: "warning"
	});
	return schema;
};
Schema.prototype.pattern = function pattern(regexp) {
	const schema = Schema(this);
	const pattern$1 = pick(regexp, ["source", "flags"]);
	schema.meta = {
		...schema.meta,
		pattern: pattern$1
	};
	return schema;
};
Schema.prototype.simplify = function simplify(value) {
	if (isVolatile(value)) value = value.get();
	if (deepEqual(value, this.meta.default, this.type === "dict")) return null;
	if (isNullable(value)) return value;
	if (this.type === "object" || this.type === "dict") {
		const result = {};
		for (const key in value) {
			const item = (this.type === "object" ? this.dict[key] : this.inner)?.simplify(value[key]);
			if (this.type === "dict" || !isNullable(item)) result[key] = item;
		}
		if (deepEqual(result, this.meta.default, this.type === "dict")) return null;
		return result;
	} else if (this.type === "array" || this.type === "tuple") {
		const result = [];
		value.forEach((value$1, index) => {
			const schema = this.type === "array" ? this.inner : this.list[index];
			const item = schema ? schema.simplify(value$1) : value$1;
			result.push(item);
		});
		return result;
	} else if (this.type === "intersect") {
		const result = {};
		for (const item of this.list) Object.assign(result, item.simplify(value));
		return result;
	} else if (this.type === "union") for (const schema of this.list) try {
		Schema.resolve(value, schema, {});
		return schema.simplify(value);
	} catch {}
	return value;
};
Schema.prototype.toString = function toString(inline) {
	return formatters[this.type]?.(this, inline) ?? `Schema<${this.type}>`;
};
Schema.prototype.role = function role(role$1, extra) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		role: role$1,
		extra
	};
	return schema;
};
for (const key of [
	"default",
	"link",
	"comment",
	"description",
	"max",
	"min",
	"step"
]) Object.assign(Schema.prototype, { [key](value) {
	const schema = Schema(this);
	schema.meta = {
		...schema.meta,
		[key]: value
	};
	return schema;
} });
Schema.prototype.volatile = function volatile() {
	if (this.meta.volatile) throw new TypeError("volatile schema is already wrapped");
	return this.extra("volatile", true);
};
const resolvers = {};
const checkedVolatile = Symbol("checked-volatile-schema");
function validateVolatileSchema(schema, path = [], blocked = false, seen = /* @__PURE__ */ new Map()) {
	const states = seen.get(schema) ?? /* @__PURE__ */ new Set();
	if (states.has(blocked)) return;
	states.add(blocked);
	seen.set(schema, states);
	if (schema.meta?.volatile && blocked) throw new ValidationError("volatile fields require a fixed object path without an enclosing volatile field", { path });
	const nested = blocked || !!schema.meta?.volatile;
	if (schema.dict) for (const [key, child] of Object.entries(schema.dict)) validateVolatileSchema(child, [...path, key], nested, seen);
	if (schema.sKey) validateVolatileSchema(schema.sKey, [...path, "<key>"], true, seen);
	if (schema.inner && (schema.type !== "lazy" || schema.inner[kSchema])) validateVolatileSchema(schema.inner, [...path, "*"], true, seen);
	if (schema.list) for (let index = 0; index < schema.list.length; index++) validateVolatileSchema(schema.list[index], [...path, String(index)], true, seen);
}
Schema.extend = function extend(type, resolve) {
	resolvers[type] = resolve;
};
Schema.resolve = function resolve(data, schema, options = {}, strict = false) {
	if (!schema) return [data];
	if (!options[checkedVolatile]) {
		validateVolatileSchema(schema, options.path);
		options = {
			...options,
			[checkedVolatile]: true
		};
	}
	if (schema.meta?.volatile) {
		const inner = Schema(schema);
		inner.meta = {
			...schema.meta,
			volatile: false
		};
		const [value, adapted] = Schema.resolve(data, inner, options, strict);
		try {
			return [createVolatile(value), adapted];
		} catch (error) {
			throw new ValidationError(error instanceof Error ? error.message : String(error), options);
		}
	}
	if (options.ignore?.(data, schema)) return [data];
	if (isNullable(data) && schema.type !== "lazy") {
		if (schema.meta.required) throw new ValidationError(`missing required value`, options);
		let current = schema;
		let fallback = schema.meta.default;
		while (current?.type === "intersect" && isNullable(fallback)) {
			current = current.list[0];
			fallback = current?.meta.default;
		}
		if (isNullable(fallback)) return [data];
		data = clone(fallback);
	}
	const callback = resolvers[schema.type];
	if (!callback) throw new ValidationError(`unsupported type "${schema.type}"`, options);
	try {
		return callback(data, schema, options, strict);
	} catch (error) {
		if (!schema.meta.loose) throw error;
		return [schema.meta.default];
	}
};
Schema.from = function from(source) {
	if (isNullable(source)) return Schema.any();
	else if ([
		"string",
		"number",
		"boolean"
	].includes(typeof source)) return Schema.const(source).required();
	else if (source[kSchema]) return source;
	else if (typeof source === "function") switch (source) {
		case String: return Schema.string().required();
		case Number: return Schema.number().required();
		case Boolean: return Schema.boolean().required();
		case Function: return Schema.function().required();
		default: return Schema.is(source).required();
	}
	else throw new TypeError(`cannot infer schema from ${source}`);
};
Schema.lazy = function lazy(builder) {
	const toJSON = () => {
		if (!schema.inner[kSchema]) {
			schema.inner = schema.builder();
			schema.inner.meta = {
				...schema.meta,
				...schema.inner.meta
			};
		}
		return schema.inner.toJSON();
	};
	const schema = new Schema({
		type: "lazy",
		builder,
		inner: { toJSON }
	});
	return schema;
};
Schema.natural = function natural() {
	return Schema.number().step(1).min(0);
};
Schema.percent = function percent() {
	return Schema.number().step(.01).min(0).max(1).role("slider");
};
Schema.date = function date() {
	return Schema.union([Schema.is(Date), Schema.transform(Schema.string().role("datetime"), (value, options) => {
		const date$1 = new Date(value);
		if (isNaN(+date$1)) throw new ValidationError(`invalid date "${value}"`, options);
		return date$1;
	}, true)]);
};
Schema.regExp = function regExp(flag = "") {
	return Schema.union([Schema.is(RegExp), Schema.transform(Schema.string().role("regexp", { flag }), (value, options) => {
		try {
			return new RegExp(value, flag);
		} catch (e) {
			throw new ValidationError(e.message, options);
		}
	}, true)]);
};
Schema.arrayBuffer = function arrayBuffer(encoding) {
	return Schema.union([
		Schema.is(ArrayBuffer),
		Schema.is(SharedArrayBuffer),
		Schema.transform(Schema.any(), (value, options) => {
			if (Binary.isSource(value)) return Binary.fromSource(value);
			throw new ValidationError(`expected ArrayBufferSource but got ${value}`, options);
		}, true),
		...encoding ? [Schema.transform(Schema.string(), (value, options) => {
			try {
				return encoding === "base64" ? Binary.fromBase64(value) : Binary.fromHex(value);
			} catch (e) {
				throw new ValidationError(e.message, options);
			}
		}, true)] : []
	]);
};
Schema.extend("lazy", (data, schema, options, strict) => {
	if (!schema.inner[kSchema]) {
		schema.inner = schema.builder();
		schema.inner.meta = {
			...schema.meta,
			...schema.inner.meta
		};
		validateVolatileSchema(schema.inner, options.path, true);
	}
	return Schema.resolve(data, schema.inner, options, strict);
});
Schema.extend("any", (data) => {
	return [data];
});
Schema.extend("never", (data, _, options) => {
	throw new ValidationError(`expected nullable but got ${data}`, options);
});
Schema.extend("const", (data, { value }, options) => {
	if (deepEqual(data, value)) return [value];
	throw new ValidationError(`expected ${value} but got ${data}`, options);
});
function checkWithinRange(data, meta, description, options, skipMin = false) {
	const { max = Infinity, min = -Infinity } = meta;
	if (data > max) throw new ValidationError(`expected ${description} <= ${max} but got ${data}`, options);
	if (data < min && !skipMin) throw new ValidationError(`expected ${description} >= ${min} but got ${data}`, options);
}
Schema.extend("string", (data, { meta }, options) => {
	if (typeof data !== "string") throw new ValidationError(`expected string but got ${data}`, options);
	if (meta.pattern) {
		const regexp = new RegExp(meta.pattern.source, meta.pattern.flags);
		if (!regexp.test(data)) throw new ValidationError(`expect string to match regexp ${regexp}`, options);
	}
	checkWithinRange(data.length, meta, "string length", options);
	return [data];
});
function decimalShift(data, digits) {
	const str = data.toString();
	if (str.includes("e")) return data * Math.pow(10, digits);
	const index = str.indexOf(".");
	if (index === -1) return data * Math.pow(10, digits);
	const frac = str.slice(index + 1);
	const integer = str.slice(0, index);
	if (frac.length <= digits) return +(integer + frac.padEnd(digits, "0"));
	return +(integer + frac.slice(0, digits) + "." + frac.slice(digits));
}
function isMultipleOf(data, min, step) {
	step = Math.abs(step);
	if (!/^\d+\.\d+$/.test(step.toString())) return (data - min) % step === 0;
	const index = step.toString().indexOf(".");
	const digits = step.toString().slice(index + 1).length;
	return Math.abs(decimalShift(data, digits) - decimalShift(min, digits)) % decimalShift(step, digits) === 0;
}
Schema.extend("number", (data, { meta }, options) => {
	if (typeof data !== "number") throw new ValidationError(`expected number but got ${data}`, options);
	checkWithinRange(data, meta, "number", options);
	const { step } = meta;
	if (step && !isMultipleOf(data, meta.min ?? 0, step)) throw new ValidationError(`expected number multiple of ${step} but got ${data}`, options);
	return [data];
});
Schema.extend("boolean", (data, _, options) => {
	if (typeof data === "boolean") return [data];
	throw new ValidationError(`expected boolean but got ${data}`, options);
});
Schema.extend("bitset", (data, { bits, meta }, options) => {
	let value = 0, keys = [];
	if (typeof data === "number") {
		value = data;
		for (const key in bits) if (data & bits[key]) keys.push(key);
	} else if (Array.isArray(data)) {
		keys = data;
		for (const key of keys) {
			if (typeof key !== "string") throw new ValidationError(`expected string but got ${key}`, options);
			if (key in bits) value |= bits[key];
		}
	} else throw new ValidationError(`expected number or array but got ${data}`, options);
	if (value === meta.default) return [value];
	return [value, keys];
});
Schema.extend("function", (data, _, options) => {
	if (typeof data === "function") return [data];
	throw new ValidationError(`expected function but got ${data}`, options);
});
Schema.extend("is", (data, { constructor }, options) => {
	if (typeof constructor === "function") {
		if (data instanceof constructor) return [data];
		throw new ValidationError(`expected ${constructor.name} but got ${data}`, options);
	} else {
		if (isNullable(data)) throw new ValidationError(`expected ${constructor} but got ${data}`, options);
		let prototype = Object.getPrototypeOf(data);
		while (prototype) {
			if (prototype.constructor?.name === constructor) return [data];
			prototype = Object.getPrototypeOf(prototype);
		}
		throw new ValidationError(`expected ${constructor} but got ${data}`, options);
	}
});
function property(data, key, schema, options) {
	try {
		const [value, adapted] = Schema.resolve(data[key], schema, {
			...options,
			path: [...options.path || [], key]
		});
		if (adapted !== void 0) data[key] = adapted;
		return value;
	} catch (e) {
		if (!options?.autofix) throw e;
		delete data[key];
		return schema.meta.volatile ? createVolatile(schema.meta.default) : schema.meta.default;
	}
}
Schema.extend("array", (data, { inner, meta }, options) => {
	if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
	checkWithinRange(data.length, meta, "array length", options, !isNullable(inner.meta.default));
	return [data.map((_, index) => property(data, index, inner, options))];
});
Schema.extend("dict", (data, { inner, sKey }, options, strict) => {
	if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
	const result = {};
	for (const key in data) {
		let rKey;
		try {
			rKey = Schema.resolve(key, sKey, options)[0];
		} catch (error) {
			if (strict) continue;
			throw error;
		}
		result[rKey] = property(data, key, inner, options);
		data[rKey] = data[key];
		if (key !== rKey) delete data[key];
	}
	return [result];
});
Schema.extend("tuple", (data, { list }, options, strict) => {
	if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
	const result = list.map((inner, index) => property(data, index, inner, options));
	if (strict) return [result];
	result.push(...data.slice(list.length));
	return [result];
});
function merge(result, data) {
	for (const key in data) {
		if (key in result) continue;
		result[key] = data[key];
	}
}
Schema.extend("object", (data, { dict }, options, strict) => {
	if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
	const result = {};
	for (const key in dict) {
		const value = property(data, key, dict[key], options);
		if (!isNullable(value) || key in data) result[key] = value;
	}
	if (!strict) merge(result, data);
	return [result];
});
Schema.extend("union", (data, { list, toString }, options, strict) => {
	const messages = [];
	for (const inner of list) try {
		return Schema.resolve(data, inner, options, strict);
	} catch (error) {
		messages.push(error);
	}
	throw new ValidationError(`expected ${toString()} but got ${JSON.stringify(data)}`, options);
});
Schema.extend("intersect", (data, { list, toString }, options, strict) => {
	if (!list.length) return [data];
	let result;
	for (const inner of list) {
		const value = Schema.resolve(data, inner, options, true)[0];
		if (isNullable(value)) continue;
		if (isNullable(result)) result = value;
		else if (typeof result !== typeof value) throw new ValidationError(`expected ${toString()} but got ${JSON.stringify(data)}`, options);
		else if (typeof value === "object") merge(result ??= {}, value);
		else if (result !== value) throw new ValidationError(`expected ${toString()} but got ${JSON.stringify(data)}`, options);
	}
	if (!strict && isPlainObject(data)) merge(result, data);
	return [result];
});
Schema.extend("transform", (data, { inner, callback, preserve }, options) => {
	const [result, adapted = data] = Schema.resolve(data, inner, options, true);
	if (preserve) return [callback(result)];
	else return [callback(result), callback(adapted)];
});
const formatters = {};
function defineMethod(name$1, keys, format) {
	formatters[name$1] = format;
	Object.assign(Schema, { [name$1](...args) {
		const schema = new Schema({ type: name$1 });
		keys.forEach((key, index) => {
			switch (key) {
				case "sKey":
					schema.sKey = args[index] ?? Schema.string();
					break;
				case "inner":
					schema.inner = Schema.from(args[index]);
					break;
				case "list":
					schema.list = args[index].map(Schema.from);
					break;
				case "dict":
					schema.dict = mapValues(args[index], Schema.from);
					break;
				case "bits":
					schema.bits = {};
					for (const key$1 in args[index]) {
						if (typeof args[index][key$1] !== "number") continue;
						schema.bits[key$1] = args[index][key$1];
					}
					break;
				case "callback": {
					const callback = schema.callback = args[index];
					callback["toJSON"] ||= () => callback.toString();
					break;
				}
				case "constructor": {
					const constructor = schema.constructor = args[index];
					if (typeof constructor === "function") constructor["toJSON"] ||= () => constructor["name"];
					break;
				}
				default: schema[key] = args[index];
			}
		});
		if (name$1 === "object" || name$1 === "dict") schema.meta.default = {};
		else if (name$1 === "array" || name$1 === "tuple") schema.meta.default = [];
		else if (name$1 === "bitset") schema.meta.default = 0;
		return schema;
	} });
}
defineMethod("is", ["constructor"], ({ constructor }) => {
	if (typeof constructor === "function") return constructor.name;
	else return constructor;
});
defineMethod("any", [], () => "any");
defineMethod("never", [], () => "never");
defineMethod("const", ["value"], ({ value }) => typeof value === "string" ? JSON.stringify(value) : value);
defineMethod("string", [], () => "string");
defineMethod("number", [], () => "number");
defineMethod("boolean", [], () => "boolean");
defineMethod("bitset", ["bits"], () => "bitset");
defineMethod("function", [], () => "function");
defineMethod("array", ["inner"], ({ inner }) => `${inner.toString(true)}[]`);
defineMethod("dict", ["inner", "sKey"], ({ inner, sKey }) => `{ [key: ${sKey.toString()}]: ${inner.toString()} }`);
defineMethod("tuple", ["list"], ({ list }) => `[${list.map((inner) => inner.toString()).join(", ")}]`);
defineMethod("object", ["dict"], ({ dict }) => {
	if (Object.keys(dict).length === 0) return "{}";
	return `{ ${Object.entries(dict).map(([key, inner]) => {
		return `${key}${inner.meta.required ? "" : "?"}: ${inner.toString()}`;
	}).join(", ")} }`;
});
defineMethod("union", ["list"], ({ list }, inline) => {
	const result = list.map(({ toString: format }) => format()).join(" | ");
	return inline ? `(${result})` : result;
});
defineMethod("intersect", ["list"], ({ list }) => {
	return `${list.map((inner) => inner.toString(true)).join(" & ")}`;
});
defineMethod("transform", [
	"inner",
	"callback",
	"preserve"
], ({ inner }, isInner) => inner.toString(isInner));

//#endregion
//#region src/society/types.ts
/** 带错误码的错误。code 是给程序看的，message 是给人看的。 */
var SocietyError = class extends Error {
	code;
	constructor(code, message, options) {
		super(message, options);
		this.name = "SocietyError";
		this.code = code;
	}
};

//#endregion
//#region src/society/fs.ts
/** node:fs/promises 的适配面。 */
function nodeFs() {
	return {
		mkdirp: async (dir) => {
			await mkdir(dir, { recursive: true });
		},
		readFile: (path) => readFile(path, "utf8"),
		readdir: (dir) => readdir(dir),
		writeFile: (path, content) => writeFile(path, content, "utf8"),
		rename: (from, to) => rename(from, to),
		remove: (path) => rm(path, { force: true })
	};
}
function isEnoent(error) {
	return error?.code === "ENOENT";
}
function messageOf$1(error) {
	return error instanceof Error ? error.message : String(error);
}
let tmpSeq = 0;
/** 原子写：临时文件 + rename。失败时清掉临时文件并抛 IO_ERROR。 */
async function atomicWrite(fs, target, content) {
	const tmp = `${target}.tmp-${process.pid}-${++tmpSeq}`;
	try {
		await fs.mkdirp(join(target, ".."));
		await fs.writeFile(tmp, content);
		await fs.rename(tmp, target);
	} catch (error) {
		await fs.remove(tmp).catch(() => void 0);
		throw new SocietyError("IO_ERROR", `写入失败: ${target}`, { cause: error });
	}
}
/**
* 读 JSON 文件。文件不存在返回 undefined（由调用方决定是「空」还是 NOT_FOUND）；
* 读失败抛 IO_ERROR；内容不是合法 JSON 抛 CORRUPT_RECORD。
*/
async function readJsonFile(fs, path, what) {
	let text;
	try {
		text = await fs.readFile(path);
	} catch (error) {
		if (isEnoent(error)) return void 0;
		throw new SocietyError("IO_ERROR", `读取失败: ${path}`, { cause: error });
	}
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new SocietyError("CORRUPT_RECORD", `${what} 不是合法 JSON: ${path}`, { cause: error });
	}
}
/** 串行写队列：把「读-改-写」整段排队，避免并发调用互相覆盖。 */
function createWriteQueue() {
	let chain = Promise.resolve();
	return (job) => {
		const run = chain.then(job, job);
		chain = run.then(() => void 0, () => void 0);
		return run;
	};
}
/** 非空字符串校验（去首尾空白）；不是字符串或为空抛 INVALID_INPUT。 */
function requireText(value, field, max) {
	if (typeof value !== "string") throw new SocietyError("INVALID_INPUT", `${field} 必须是字符串`);
	const trimmed = value.trim();
	if (trimmed === "") throw new SocietyError("INVALID_INPUT", `${field} 不能为空`);
	if (trimmed.length > max) throw new SocietyError("INVALID_INPUT", `${field} 超过 ${max} 个字符`);
	return trimmed;
}

//#endregion
//#region src/society/role-doc.ts
const ROLE_FENCE_START = "<!-- dsh-agent-society:role -->";
const ROLE_FENCE_END = "<!-- /dsh-agent-society:role -->";
function linesOf(text) {
	const lines = [];
	let start = 0;
	for (const raw of text.split("\n")) {
		lines.push({
			text: raw.endsWith("\r") ? raw.slice(0, -1) : raw,
			start
		});
		start += raw.length + 1;
	}
	return lines;
}
function invalid(fileBase, reason) {
	return new SocietyError("INVALID_INPUT", `角色文件 ${fileBase}.md 无效：${reason}`);
}
/**
* 由名称派生角色 ID：可读片段 + 名称 sha256 的前 6 位。
* 可读片段只留字母数字、连字符、下划线，天然是安全的文件名。
*/
function deriveRoleId(name$1) {
	let slug = name$1.toLowerCase().replace(/[^\p{L}\p{N}\-_\s]/gu, "-").replace(/\s+/g, "-").replace(/-+/g, "-").slice(0, 32).replace(/-+$/, "");
	if (slug === "") slug = "role";
	const hash = createHash("sha256").update(name$1).digest("hex").slice(0, 6);
	return `${slug}-${hash}`;
}
/** 序列化角色文件内容。 */
function serializeRoleDocument(role) {
	return `${ROLE_FENCE_START}\n${JSON.stringify({
		id: role.id,
		name: role.name,
		description: role.description
	})}\n${ROLE_FENCE_END}\n${role.promptBody.replace(/\n+$/, "")}\n`;
}
/** 解析角色文件内容；格式不对抛 INVALID_INPUT。fileBase 是去掉扩展名的文件名。 */
function parseRoleDocument(fileBase, text) {
	const lines = linesOf(text);
	if (lines[0]?.text !== ROLE_FENCE_START) throw invalid(fileBase, "文件必须以角色围栏开头");
	const end = lines.findIndex((line, index) => index > 0 && line.text === ROLE_FENCE_END);
	if (end < 0) throw invalid(fileBase, "角色围栏缺结束标记");
	let parsed;
	try {
		parsed = JSON.parse(text.slice(lines[1].start, lines[end].start));
	} catch (error) {
		throw invalid(fileBase, `角色围栏不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
	}
	const record = parsed;
	if (record === null || typeof record !== "object") throw invalid(fileBase, "角色围栏必须是对象");
	if (record.id !== fileBase) throw invalid(fileBase, `角色围栏 id（${String(record.id)}）与文件名不一致`);
	if (typeof record.name !== "string" || record.name.trim() === "") throw invalid(fileBase, "角色围栏缺 name");
	if (typeof record.description !== "string") throw invalid(fileBase, "角色围栏缺 description");
	const body = end + 1 < lines.length ? text.slice(lines[end + 1].start) : "";
	return {
		id: fileBase,
		name: record.name,
		description: record.description,
		promptBody: body.replace(/\n+$/, "")
	};
}

//#endregion
//#region src/society/role-store.ts
const ROLE_EXT = ".md";
const NAME_MAX = 64;
const DESCRIPTION_MAX = 500;
const PROMPT_MAX = 1e5;
const KEY_MAX = 128;
/** 角色名：非空、不含控制字符（换行也不允许）。 */
function validateRoleName(value) {
	const name$1 = requireText(value, "name", NAME_MAX);
	if (/[\u0000-\u001f]/.test(name$1)) throw new SocietyError("INVALID_INPUT", "name 不能含控制字符");
	return name$1;
}
function uniqueId(taken, base) {
	if (!taken.has(base)) return base;
	for (let n = 2;; n += 1) {
		const candidate = `${base}-${n}`;
		if (!taken.has(candidate)) return candidate;
	}
}
function createRoleStore(dataDir, deps = {}) {
	const fs = deps.fs ?? nodeFs();
	const rolesDir = join(dataDir, "roles");
	const rolePath = (id) => join(rolesDir, `${id}${ROLE_EXT}`);
	const enqueue = deps.queue ?? createWriteQueue();
	const warned = /* @__PURE__ */ new Set();
	let lastProblems = [];
	const readAll = async () => {
		let names;
		try {
			names = await fs.readdir(rolesDir);
		} catch (error) {
			if (isEnoent(error)) {
				lastProblems = [];
				return [];
			}
			throw new SocietyError("IO_ERROR", `读取失败: ${rolesDir}`, { cause: error });
		}
		const files = [];
		const problems = [];
		for (const filename of names) {
			if (!filename.endsWith(ROLE_EXT)) continue;
			const base = filename.slice(0, -3);
			if (base === "") continue;
			try {
				files.push(parseRoleDocument(base, await fs.readFile(join(rolesDir, filename))));
			} catch (error) {
				if (isEnoent(error)) continue;
				problems.push({
					file: filename,
					reason: messageOf$1(error)
				});
				if (!warned.has(filename)) {
					warned.add(filename);
					console.warn(`[dsh-agent-society] 跳过读不出来的角色 ${filename}: ${messageOf$1(error)}`);
				}
			}
		}
		lastProblems = problems;
		return files;
	};
	const find = (files, key) => files.find((file) => file.id === key) ?? files.find((file) => file.name === key);
	return {
		async create(input) {
			const name$1 = validateRoleName(input.name);
			const description = requireText(input.description, "description", DESCRIPTION_MAX);
			const promptBody = requireText(input.promptBody, "promptBody", PROMPT_MAX);
			return enqueue(async () => {
				const files = await readAll();
				if (files.some((file) => file.name === name$1)) throw new SocietyError("CONFLICT", `角色名称已存在: ${name$1}`);
				const id = uniqueId(new Set([...files.map((file) => file.id), ...lastProblems.map((problem) => problem.file.slice(0, -3))]), deriveRoleId(name$1));
				const role = {
					id,
					name: name$1,
					description,
					promptBody
				};
				await atomicWrite(fs, rolePath(id), serializeRoleDocument(role));
				return role;
			});
		},
		async read(key) {
			const wanted = requireText(key, "roleId", KEY_MAX);
			const found = find(await readAll(), wanted);
			if (found === void 0) throw new SocietyError("NOT_FOUND", `角色不存在: ${wanted}`);
			return found;
		},
		async list() {
			const files = await readAll();
			files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);
			return files;
		},
		async remove(key, guard) {
			const wanted = requireText(key, "roleId", KEY_MAX);
			return enqueue(async () => {
				const target = find(await readAll(), wanted);
				if (target === void 0) return false;
				await guard?.(target);
				await fs.remove(rolePath(target.id));
				return true;
			});
		},
		async problems() {
			await readAll();
			return [...lastProblems];
		}
	};
}

//#endregion
//#region src/society/session-lifecycle.ts
function createSessionLifecycle(deps) {
	const rootHandles = /* @__PURE__ */ new Map();
	const requireHost = () => {
		const host = deps.subagents();
		if (host === void 0 || typeof host.startActivation !== "function" || typeof host.sendMessage !== "function") throw new SocietyError("HOST_UNAVAILABLE", "宿主子代理服务（subagents）不可用");
		return host;
	};
	const requireSessionQuery = () => {
		const host = deps.sessionQuery?.();
		if (host === void 0 || typeof host.readSurface !== "function") throw new SocietyError("HOST_UNAVAILABLE", "宿主会话查询服务（sessionQuery）不可用");
		return host;
	};
	const sendMessage = async (input) => {
		const host = requireHost();
		let messageId;
		try {
			messageId = await host.sendMessage(input.sender, input.targetId, [{
				type: "text",
				text: input.content
			}], { signal: input.signal ?? new AbortController().signal });
		} catch (error) {
			throw new SocietyError("HOST_ERROR", `向会话 ${input.targetId} 投消息失败：${messageOf$1(error)}`, { cause: error });
		}
		return { messageId: typeof messageId === "string" ? messageId : String(messageId) };
	};
	return {
		async startActivation(input) {
			const label = requireText(input.label, "label", 200);
			const childId = requireText(input.childId, "childId", 200);
			const cwd = input.cwd === void 0 ? void 0 : requireText(input.cwd, "cwd", 1024);
			const agentPreset = input.agentPreset === void 0 ? void 0 : requireText(input.agentPreset, "agentPreset", 200);
			const host = requireHost();
			let receipt;
			try {
				receipt = await host.startActivation({
					provider: "spawn",
					label,
					parent: input.parent,
					prompt: [{
						type: "text",
						text: input.prompt
					}],
					childId,
					...cwd === void 0 ? {} : { cwd },
					...agentPreset === void 0 ? {} : { agentPreset },
					signal: input.signal ?? new AbortController().signal,
					delivery: "parent"
				});
			} catch (error) {
				throw new SocietyError("HOST_ERROR", `启动成员会话失败（childId=${childId}）：${messageOf$1(error)}`, { cause: error });
			}
			const echoed = receipt?.childId;
			if (echoed !== childId) throw new SocietyError("HOST_ERROR", `宿主回执的 childId 与预分配不一致（预分配 ${childId}，回执 ${String(echoed)}）`);
			receipt.result?.catch((error) => {
				console.warn(`[dsh-agent-society] 成员会话 ${childId} 结束时报错: ${messageOf$1(error)}`);
			});
			return { childId };
		},
		sendMessage,
		async readSurface(input) {
			const host = requireSessionQuery();
			let raw;
			try {
				raw = await host.readSurface(input.sessionId);
			} catch (error) {
				throw new SocietyError("HOST_ERROR", `读取会话 ${input.sessionId} 的上下文失败：${messageOf$1(error)}`, { cause: error });
			}
			const events = raw?.events;
			if (!Array.isArray(events)) throw new SocietyError("HOST_ERROR", `宿主返回的会话表面缺 events 数组（会话 ${input.sessionId}）`);
			const surface = [];
			for (const item of events) {
				const event = item;
				if (event === null || typeof event !== "object" || typeof event.seq !== "number" || typeof event.type !== "string") throw new SocietyError("HOST_ERROR", `宿主返回的会话表面事件格式不对（会话 ${input.sessionId}）`);
				surface.push({
					seq: event.seq,
					type: event.type,
					data: event.data
				});
			}
			return { events: surface };
		},
		registerRootHandle(rootSessionId, agent) {
			rootHandles.set(requireText(rootSessionId, "rootSessionId", 200), agent);
		},
		getRootHandle(rootSessionId) {
			return rootHandles.get(rootSessionId);
		},
		clearRootHandles() {
			rootHandles.clear();
		},
		async relayMemberMessage(input) {
			const rootAgent = rootHandles.get(input.rootSessionId);
			if (rootAgent === void 0) throw new SocietyError("HOST_UNAVAILABLE", `工作空间 ${input.rootSessionId} 的 Root 会话当前不在线`);
			return sendMessage({
				sender: rootAgent,
				targetId: input.targetChildId,
				content: input.content,
				signal: input.signal
			});
		},
		async retireMember(input) {
			const childId = requireText(input.childId, "childId", 200);
			const host = requireHost();
			const warnings = [];
			let interrupted = false;
			let drained = false;
			if (typeof host.interrupt !== "function") warnings.push(`宿主不支持 interrupt，成员 ${childId} 未能中断`);
			else try {
				await host.interrupt(childId, {
					kind: "ancestor",
					agent: input.parent
				});
				interrupted = true;
			} catch (error) {
				warnings.push(`中断成员 ${childId} 失败：${messageOf$1(error)}`);
			}
			if (typeof host.drainChildren !== "function") warnings.push(`宿主不支持 drainChildren，成员 ${childId} 的执行句柄未能释放`);
			else try {
				await host.drainChildren(input.parent, [childId]);
				drained = true;
			} catch (error) {
				warnings.push(`释放成员 ${childId} 的执行句柄失败：${messageOf$1(error)}`);
			}
			return {
				interrupted,
				drained,
				warnings
			};
		}
	};
}

//#endregion
//#region src/society/prompt.ts
/** 自治团队协作原则：进入公共段，不因成员不同而变化。 */
const COLLABORATION_RULES = [
	"- 与队友自由讨论，可以先讨论再执行，也可以边讨论边执行；不绑定固定流程。",
	"- 工作空间内除 `.meta/` 外的文档、目录和产物由团队自由组织与维护。",
	"- 疑问先与队友讨论，仍无法解决时汇总报 Root，由 Root 决定是否转问用户。",
	"- 出现争议时先把观点与依据说清楚，最终服从 Root 裁决。",
	"- 汇报先说结论，再说依据：做了什么、证据在哪、哪些没验证。"
].join("\n");
/** 只裁掉首尾空行，不改写公共上下文正文。 */
function trimBlankLines(text) {
	return text.replace(/^(?:\r?\n)+/, "").replace(/(?:\r?\n)+$/, "");
}
/**
* 渲染公共段。
*
* 同一 (workspace.rootSessionId, workspace.contextVersion) 与同一 contextBody 下，
* 输出必须逐字节一致；createdAt 等元数据不进入文本。
*/
function renderSharedContext(workspace, contextBody) {
	const lines = [
		"# 协作工作空间",
		`- 工作空间根目录：${workspace.workspaceDir}`,
		"",
		"## 工作空间约定",
		"- 工作空间内除 `.meta/` 由插件管理外，其余目录与文件完全由团队自由组织、命名与维护。",
		"- `.meta/` 只保存插件元数据，成员不要手工修改。",
		"",
		"## 自治协作原则",
		COLLABORATION_RULES
	];
	const context = contextBody === void 0 ? "" : trimBlankLines(contextBody);
	if (context.trim() !== "") lines.push("", "## 公共上下文", context);
	return lines.join("\n");
}

//#endregion
//#region src/society/workspace-store.ts
const SOCIETY_DIR_NAME = ".agent-society";
const META_DIR_NAME = ".meta";
const WORKSPACE_META_FILE = "workspace.json";
const CONTEXT_FILE = "context.md";
const WORKSPACES_INDEX_FILE = "workspaces-index.json";
const ROOT_SESSION_ID_MAX = 160;
const PROJECT_DIR_MAX = 1024;
const CONTEXT_MAX = 2e5;
const DEFAULT_CONTEXT_CACHE_LIMIT = 64;
/** 校验 rootSessionId：非空、限长、禁 `..` 与路径分隔符及控制字符。非法抛 INVALID_INPUT。 */
function validateRootSessionId(value) {
	const id = requireText(value, "rootSessionId", ROOT_SESSION_ID_MAX);
	if (id === "." || id === ".." || id.includes("..")) throw new SocietyError("INVALID_INPUT", "rootSessionId 不能包含 ..");
	if (/[\\/]/.test(id)) throw new SocietyError("INVALID_INPUT", "rootSessionId 不能包含路径分隔符");
	if (/[\u0000-\u001f\u007f]/.test(id)) throw new SocietyError("INVALID_INPUT", "rootSessionId 不能含控制字符");
	return id;
}
/** 校验 projectDir：非空字符串、限长、无控制字符。 */
function validateProjectDir(value) {
	if (typeof value !== "string") throw new SocietyError("INVALID_INPUT", "projectDir 必须是字符串");
	const dir = value.trim();
	if (dir === "") throw new SocietyError("INVALID_INPUT", "projectDir 不能为空");
	if (dir.length > PROJECT_DIR_MAX) throw new SocietyError("INVALID_INPUT", `projectDir 超过 ${PROJECT_DIR_MAX} 个字符`);
	if (/[\u0000-\u001f\u007f]/.test(dir)) throw new SocietyError("INVALID_INPUT", "projectDir 不能含控制字符");
	return dir;
}
/** 工作空间目录：<projectDir>/.agent-society/<rootSessionId>。 */
function workspaceDirOf(projectDir, rootSessionId) {
	return join(projectDir, SOCIETY_DIR_NAME, rootSessionId);
}
/** .meta 目录。 */
function metaDirOf(projectDir, rootSessionId) {
	return join(workspaceDirOf(projectDir, rootSessionId), META_DIR_NAME);
}
/** workspace.json 路径。 */
function workspaceMetaPathOf(projectDir, rootSessionId) {
	return join(metaDirOf(projectDir, rootSessionId), WORKSPACE_META_FILE);
}
/** context.md 路径。 */
function contextPathOf(projectDir, rootSessionId) {
	return join(metaDirOf(projectDir, rootSessionId), CONTEXT_FILE);
}
function parseMeta(path, value) {
	const row = value;
	if (!(row !== null && typeof row === "object" && !Array.isArray(row) && typeof row.rootSessionId === "string" && row.rootSessionId !== "" && typeof row.projectDir === "string" && row.projectDir !== "" && typeof row.workspaceDir === "string" && row.workspaceDir !== "" && typeof row.contextVersion === "number" && Number.isInteger(row.contextVersion) && row.contextVersion >= 0 && typeof row.createdAt === "number" && Number.isFinite(row.createdAt))) throw new SocietyError("CORRUPT_RECORD", `工作空间元信息字段不完整或类型不对: ${path}`);
	return {
		rootSessionId: row.rootSessionId,
		projectDir: row.projectDir,
		workspaceDir: row.workspaceDir,
		contextVersion: row.contextVersion,
		createdAt: row.createdAt
	};
}
const defaultRender = (workspace, contextBody) => renderSharedContext(workspace, contextBody);
function createWorkspaceStore(dataDir, deps = {}) {
	const fs = deps.fs ?? nodeFs();
	const now = deps.now ?? (() => Date.now());
	const enqueue = deps.queue ?? createWriteQueue();
	const render = deps.render ?? defaultRender;
	const cacheLimit = Math.max(1, deps.contextCacheLimit ?? DEFAULT_CONTEXT_CACHE_LIMIT);
	const indexPath = join(dataDir, WORKSPACES_INDEX_FILE);
	/** 公共段缓存：key = `${rootSessionId}@${contextVersion}`。 */
	const contextCache = /* @__PURE__ */ new Map();
	const readIndex = async () => {
		const parsed = await readJsonFile(fs, indexPath, "工作空间索引");
		if (parsed === void 0) return { workspaces: {} };
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new SocietyError("CORRUPT_RECORD", `工作空间索引不是对象: ${indexPath}`);
		const raw = parsed.workspaces;
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new SocietyError("CORRUPT_RECORD", `工作空间索引缺 workspaces 对象: ${indexPath}`);
		const workspaces = {};
		for (const [key, entry] of Object.entries(raw)) {
			const meta = parseMeta(indexPath, entry);
			if (meta.rootSessionId !== key) throw new SocietyError("CORRUPT_RECORD", `工作空间索引的键与 rootSessionId 不一致: ${indexPath}`);
			workspaces[key] = meta;
		}
		return { workspaces };
	};
	const writeIndex = (index) => atomicWrite(fs, indexPath, `${JSON.stringify(index, null, 2)}\n`);
	const readMeta = async (projectDir, rootSessionId) => {
		const path = workspaceMetaPathOf(projectDir, rootSessionId);
		const parsed = await readJsonFile(fs, path, "工作空间元信息");
		if (parsed === void 0) return void 0;
		const meta = parseMeta(path, parsed);
		if (meta.rootSessionId !== rootSessionId) throw new SocietyError("CORRUPT_RECORD", `workspace.json 的 rootSessionId 与路径不一致: ${path}`);
		return meta;
	};
	/** 读 context.md 全文；不存在返回 ''；读失败或非 UTF-8 走 IO_ERROR。 */
	const readContextFile = async (projectDir, rootSessionId) => {
		const path = contextPathOf(projectDir, rootSessionId);
		try {
			return {
				text: await fs.readFile(path),
				exists: true
			};
		} catch (error) {
			if (isEnoent(error)) return {
				text: "",
				exists: false
			};
			throw new SocietyError("IO_ERROR", `读取失败: ${path}`, { cause: error });
		}
	};
	/** 不经写队列的读：先查索引确定 projectDir，再读 workspace.json（权威）。 */
	const getMeta = async (rootSessionId) => {
		const id = validateRootSessionId(rootSessionId);
		const entry = (await readIndex()).workspaces[id];
		if (entry === void 0) throw new SocietyError("NOT_FOUND", `工作空间不存在: ${id}`);
		const meta = await readMeta(entry.projectDir, id);
		if (meta === void 0) throw new SocietyError("NOT_FOUND", `工作空间元数据不存在: ${entry.projectDir}`);
		return meta;
	};
	const remember = (key, text) => {
		contextCache.delete(key);
		contextCache.set(key, text);
		while (contextCache.size > cacheLimit) {
			const oldest = contextCache.keys().next().value;
			if (oldest === void 0) break;
			contextCache.delete(oldest);
		}
	};
	return {
		async ensure(rootSessionId, projectDir) {
			const id = validateRootSessionId(rootSessionId);
			const dir = validateProjectDir(projectDir);
			return enqueue(async () => {
				const index = await readIndex();
				const byIndex = index.workspaces[id];
				if (byIndex !== void 0 && byIndex.projectDir !== dir) throw new SocietyError("CONFLICT", `工作空间 ${id} 已绑定到另一个项目目录: ${byIndex.projectDir}`);
				const existing = await readMeta(dir, id);
				if (existing !== void 0) {
					if (existing.projectDir !== dir) throw new SocietyError("CONFLICT", `工作空间 ${id} 的 workspace.json 指向另一个项目目录: ${existing.projectDir}`);
					if (byIndex === void 0) {
						index.workspaces[id] = existing;
						await writeIndex(index);
					}
					return existing;
				}
				const meta = {
					rootSessionId: id,
					projectDir: dir,
					workspaceDir: workspaceDirOf(dir, id),
					contextVersion: 0,
					createdAt: byIndex?.createdAt ?? now()
				};
				await fs.mkdirp(metaDirOf(dir, id));
				await atomicWrite(fs, workspaceMetaPathOf(dir, id), `${JSON.stringify(meta, null, 2)}\n`);
				index.workspaces[id] = meta;
				try {
					await writeIndex(index);
				} catch (error) {
					await fs.remove(workspaceMetaPathOf(dir, id)).catch(() => void 0);
					throw error;
				}
				return meta;
			});
		},
		async get(rootSessionId) {
			return getMeta(rootSessionId);
		},
		async list() {
			const index = await readIndex();
			const rows = [];
			for (const entry of Object.values(index.workspaces)) {
				const meta = await readMeta(entry.projectDir, entry.rootSessionId);
				rows.push(meta ?? entry);
			}
			rows.sort((a, b) => a.createdAt - b.createdAt || (a.rootSessionId < b.rootSessionId ? -1 : a.rootSessionId > b.rootSessionId ? 1 : 0));
			return rows;
		},
		async readContext(rootSessionId) {
			const meta = await getMeta(rootSessionId);
			return (await readContextFile(meta.projectDir, meta.rootSessionId)).text;
		},
		async updateContext(rootSessionId, content, guard) {
			const id = validateRootSessionId(rootSessionId);
			if (typeof content !== "string") throw new SocietyError("INVALID_INPUT", "content 必须是字符串");
			if (content.length > CONTEXT_MAX) throw new SocietyError("INVALID_INPUT", `content 超过 ${CONTEXT_MAX} 个字符`);
			return enqueue(async () => {
				const meta = await getMeta(id);
				const current = await readContextFile(meta.projectDir, meta.rootSessionId);
				await guard?.(meta, current.text);
				if (content === current.text) return meta;
				const next = {
					...meta,
					contextVersion: meta.contextVersion + 1
				};
				const contextPath = contextPathOf(meta.projectDir, meta.rootSessionId);
				await atomicWrite(fs, contextPath, content);
				try {
					await atomicWrite(fs, workspaceMetaPathOf(meta.projectDir, meta.rootSessionId), `${JSON.stringify(next, null, 2)}\n`);
				} catch (error) {
					await (current.exists ? atomicWrite(fs, contextPath, current.text).catch(() => void 0) : fs.remove(contextPath).catch(() => void 0));
					throw error;
				}
				return next;
			});
		},
		async sharedContext(rootSessionId) {
			const meta = await getMeta(rootSessionId);
			const key = `${meta.rootSessionId}@${meta.contextVersion}`;
			const cached = contextCache.get(key);
			if (cached !== void 0) {
				remember(key, cached);
				return {
					contextVersion: meta.contextVersion,
					text: cached
				};
			}
			const body = (await readContextFile(meta.projectDir, meta.rootSessionId)).text;
			let text;
			try {
				text = render(meta, body === "" ? void 0 : body);
			} catch (error) {
				throw new SocietyError("IO_ERROR", `渲染公共段失败: ${messageOf$1(error)}`, { cause: error });
			}
			remember(key, text);
			return {
				contextVersion: meta.contextVersion,
				text
			};
		}
	};
}

//#endregion
//#region src/society/team-registry.ts
const TEAM_FILE = "team.json";
const MEMBERS_INDEX_FILE = "members-index.json";
const ROLE_NAME_MAX = 64;
const ROLE_DESCRIPTION_MAX = 500;
const ROLE_PROMPT_MAX = 1e5;
const ROLE_KEY_MAX = 64;
const SESSION_ID_MAX = 160;
const REASON_MAX = 500;
const ROLE_KEY_PATTERN = /^[\p{L}\p{N}_-]{1,64}$/u;
const CHILD_ID_PATTERN = /^[\p{L}\p{N}_-]{1,160}$/u;
/** childId 里的根会话短前缀：去掉开头的 session- 与所有非字母数字字符，取前 8 位小写。 */
function rootShortId(rootSessionId) {
	const compact = rootSessionId.replace(/^session[-_]?/i, "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
	return (compact === "" ? "root" : compact).slice(0, 8);
}
/** 角色键：优先 roleId，没有就由角色名派生；只留字母数字下划线连字符，限长 64。 */
function roleKeyOf(role) {
	const cleaned = (role.roleId !== void 0 && role.roleId !== "" ? role.roleId : deriveRoleId(role.name)).replace(/[^\p{L}\p{N}_-]/gu, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, ROLE_KEY_MAX).replace(/-+$/g, "");
	return cleaned === "" ? "role" : cleaned;
}
/** childId 格式：s<rootShortId>-<roleKey>-<seq>。 */
function formatChildId(rootSessionId, roleKey, seq) {
	return `s${rootShortId(rootSessionId)}-${roleKey}-${seq}`;
}
/** 分片路径：<projectDir>/.agent-society/<rootSessionId>/.meta/team.json。 */
function teamShardPathOf(projectDir, rootSessionId) {
	return join(metaDirOf(projectDir, rootSessionId), TEAM_FILE);
}
function parseRoleSnapshot(path, value) {
	const row = value;
	if (!(row !== null && typeof row === "object" && !Array.isArray(row) && (row.roleId === void 0 || typeof row.roleId === "string" && row.roleId !== "") && typeof row.name === "string" && row.name !== "" && typeof row.description === "string" && typeof row.promptBody === "string")) throw new SocietyError("CORRUPT_RECORD", `成员角色快照字段不完整或类型不对: ${path}`);
	const role = {
		name: row.name,
		description: row.description,
		promptBody: row.promptBody
	};
	if (typeof row.roleId === "string") role.roleId = row.roleId;
	return role;
}
function parseBinding(path, value) {
	const row = value;
	const phase = row?.phase;
	if (!(row !== null && typeof row === "object" && !Array.isArray(row) && typeof row.childId === "string" && CHILD_ID_PATTERN.test(row.childId) && typeof row.rootSessionId === "string" && row.rootSessionId !== "" && typeof row.projectDir === "string" && row.projectDir !== "" && (phase === "reserved" || phase === "active" || phase === "retired") && typeof row.seq === "number" && Number.isInteger(row.seq) && row.seq >= 1 && typeof row.createdAt === "number" && Number.isFinite(row.createdAt) && (row.retiredAt === void 0 || typeof row.retiredAt === "number" && Number.isFinite(row.retiredAt)) && (row.retiredReason === void 0 || typeof row.retiredReason === "string") && (row.sourceMemberId === void 0 || typeof row.sourceMemberId === "string" && row.sourceMemberId !== ""))) throw new SocietyError("CORRUPT_RECORD", `成员绑定字段不完整或类型不对: ${path}`);
	const binding = {
		childId: row.childId,
		rootSessionId: row.rootSessionId,
		projectDir: row.projectDir,
		role: parseRoleSnapshot(path, row.role),
		phase,
		seq: row.seq,
		createdAt: row.createdAt
	};
	if (typeof row.retiredAt === "number") binding.retiredAt = row.retiredAt;
	if (typeof row.retiredReason === "string") binding.retiredReason = row.retiredReason;
	if (typeof row.sourceMemberId === "string") binding.sourceMemberId = row.sourceMemberId;
	return binding;
}
function parseMembers(path, raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new SocietyError("CORRUPT_RECORD", `成员表缺对象: ${path}`);
	const members = {};
	for (const [key, row] of Object.entries(raw)) {
		const binding = parseBinding(path, row);
		if (binding.childId !== key) throw new SocietyError("CORRUPT_RECORD", `成员表的键与 childId 不一致: ${path}`);
		members[key] = binding;
	}
	return members;
}
function parseSequences(path, raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new SocietyError("CORRUPT_RECORD", `团队分片缺 sequences 对象: ${path}`);
	const sequences = {};
	for (const [key, seq] of Object.entries(raw)) {
		if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) throw new SocietyError("CORRUPT_RECORD", `成员序号不是非负整数: ${path}`);
		sequences[key] = seq;
	}
	return sequences;
}
function validateRoleInput(role) {
	if (role === null || typeof role !== "object" || Array.isArray(role)) throw new SocietyError("INVALID_INPUT", "role 必须是角色快照对象");
	const input = role;
	const name$1 = requireText(input.name, "role.name", ROLE_NAME_MAX);
	if (/[\u0000-\u001f]/.test(name$1)) throw new SocietyError("INVALID_INPUT", "role.name 不能含控制字符");
	if (typeof input.description !== "string") throw new SocietyError("INVALID_INPUT", "role.description 必须是字符串");
	const description = input.description.trim();
	if (description.length > ROLE_DESCRIPTION_MAX) throw new SocietyError("INVALID_INPUT", `role.description 超过 ${ROLE_DESCRIPTION_MAX} 个字符`);
	const snapshot$1 = {
		name: name$1,
		description,
		promptBody: requireText(input.promptBody, "role.promptBody", ROLE_PROMPT_MAX)
	};
	if (input.roleId !== void 0) snapshot$1.roleId = requireText(input.roleId, "role.roleId", 128);
	return snapshot$1;
}
function optionalSessionId(value, field) {
	if (value === void 0) return void 0;
	if (typeof value !== "string" || value === "" || value.length > SESSION_ID_MAX) throw new SocietyError("INVALID_INPUT", `${field} 必须是不超过 ${SESSION_ID_MAX} 个字符的非空字符串`);
	return value;
}
function validateChildIdKey(childId) {
	if (typeof childId !== "string" || childId === "") throw new SocietyError("INVALID_INPUT", "childId 不能为空");
	return childId;
}
function cloneShard(shard) {
	return JSON.parse(JSON.stringify(shard));
}
function sortBindings(rows) {
	return rows.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq || (a.childId < b.childId ? -1 : a.childId > b.childId ? 1 : 0));
}
function createTeamRegistry(dataDir, deps = {}) {
	const fs = deps.fs ?? nodeFs();
	const now = deps.now ?? (() => Date.now());
	const enqueue = deps.queue ?? createWriteQueue();
	const indexPath = join(dataDir, MEMBERS_INDEX_FILE);
	const readIndex = async () => {
		const parsed = await readJsonFile(fs, indexPath, "成员索引");
		if (parsed === void 0) return { members: {} };
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new SocietyError("CORRUPT_RECORD", `成员索引不是对象: ${indexPath}`);
		const raw = parsed.members;
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new SocietyError("CORRUPT_RECORD", `成员索引缺 members 对象: ${indexPath}`);
		return { members: parseMembers(indexPath, raw) };
	};
	const writeIndex = (index) => atomicWrite(fs, indexPath, `${JSON.stringify(index, null, 2)}\n`);
	const readShard = async (projectDir, rootSessionId) => {
		const path = teamShardPathOf(projectDir, rootSessionId);
		const parsed = await readJsonFile(fs, path, "团队名册");
		if (parsed === void 0) return {
			rootSessionId,
			projectDir,
			sequences: {},
			members: {}
		};
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new SocietyError("CORRUPT_RECORD", `团队名册不是对象: ${path}`);
		const raw = parsed;
		if (typeof raw.rootSessionId !== "string" || raw.rootSessionId !== rootSessionId) throw new SocietyError("CORRUPT_RECORD", `团队名册的 rootSessionId 与路径不一致: ${path}`);
		if (typeof raw.projectDir !== "string" || raw.projectDir !== projectDir) throw new SocietyError("CORRUPT_RECORD", `团队名册的 projectDir 与路径不一致: ${path}`);
		return {
			rootSessionId,
			projectDir,
			sequences: parseSequences(path, raw.sequences),
			members: parseMembers(path, raw.members)
		};
	};
	const writeShard = (shard) => atomicWrite(fs, teamShardPathOf(shard.projectDir, shard.rootSessionId), `${JSON.stringify(shard, null, 2)}\n`);
	/**
	* 先写分片再写索引；索引写失败时把分片回滚到 snapshot 再抛出原错误。
	* 回滚本身失败不掩盖原错误（原错误优先）。
	*/
	const commit = async (shard, index, snapshot$1) => {
		await writeShard(shard);
		try {
			await writeIndex(index);
		} catch (error) {
			await writeShard(snapshot$1).catch(() => void 0);
			throw error;
		}
	};
	const listByWorkspace = async (rootSessionId) => {
		const id = validateRootSessionId(rootSessionId);
		const index = await readIndex();
		const indexed = [];
		for (const row of Object.values(index.members)) if (row.rootSessionId === id) indexed.push(row);
		if (indexed.length === 0) return [];
		const projectDir = indexed[0].projectDir;
		const shard = await readShard(projectDir, id);
		const rows = /* @__PURE__ */ new Map();
		for (const childId of Object.keys(shard.members)) {
			const live = index.members[childId];
			if (live !== void 0 && live.rootSessionId === id) rows.set(childId, live);
		}
		for (const row of indexed) if (!rows.has(row.childId)) rows.set(row.childId, row);
		return sortBindings([...rows.values()]);
	};
	return {
		async reserve(input, guard) {
			const rootSessionId = validateRootSessionId(input.rootSessionId);
			const projectDir = validateProjectDir(input.projectDir);
			const role = validateRoleInput(input.role);
			const roleKey = input.roleKey === void 0 ? roleKeyOf(role) : requireText(input.roleKey, "roleKey", ROLE_KEY_MAX);
			if (!ROLE_KEY_PATTERN.test(roleKey)) throw new SocietyError("INVALID_INPUT", `roleKey 只能含字母数字下划线连字符: ${roleKey}`);
			const sourceMemberId = optionalSessionId(input.sourceMemberId, "sourceMemberId");
			return enqueue(async () => {
				const [index, shard] = await Promise.all([readIndex(), readShard(projectDir, rootSessionId)]);
				await guard?.();
				let seq = (shard.sequences[roleKey] ?? 0) + 1;
				let childId = formatChildId(rootSessionId, roleKey, seq);
				while (index.members[childId] !== void 0 || shard.members[childId] !== void 0) {
					seq += 1;
					childId = formatChildId(rootSessionId, roleKey, seq);
				}
				const binding = {
					childId,
					rootSessionId,
					projectDir,
					role: { ...role },
					phase: "reserved",
					seq,
					createdAt: now()
				};
				if (sourceMemberId !== void 0) binding.sourceMemberId = sourceMemberId;
				shard.sequences[roleKey] = seq;
				shard.members[childId] = binding;
				index.members[childId] = binding;
				const rollback = cloneShard(shard);
				delete rollback.members[childId];
				await commit(shard, index, rollback);
				return binding;
			});
		},
		async markStarted(childId) {
			const id = validateChildIdKey(childId);
			return enqueue(async () => {
				const index = await readIndex();
				const row = index.members[id];
				if (row === void 0) throw new SocietyError("NOT_FOUND", `成员不存在: ${id}`);
				if (row.phase === "active") return row;
				if (row.phase === "retired") throw new SocietyError("CONFLICT", `成员已下线，不能重新启动: ${id}`);
				const shard = await readShard(row.projectDir, row.rootSessionId);
				const snapshot$1 = cloneShard(shard);
				const started = {
					...row,
					phase: "active"
				};
				shard.members[id] = started;
				index.members[id] = started;
				await commit(shard, index, snapshot$1);
				return started;
			});
		},
		async release(childId) {
			const id = validateChildIdKey(childId);
			return enqueue(async () => {
				const index = await readIndex();
				const row = index.members[id];
				if (row === void 0) return false;
				if (row.phase !== "reserved") throw new SocietyError("CONFLICT", `只有预留中的成员可以撤销，当前阶段 ${row.phase}: ${id}`);
				const shard = await readShard(row.projectDir, row.rootSessionId);
				const snapshot$1 = cloneShard(shard);
				delete index.members[id];
				delete shard.members[id];
				await commit(shard, index, snapshot$1);
				return true;
			});
		},
		async retire(childId, reason, guard) {
			const id = validateChildIdKey(childId);
			let retiredReason;
			if (reason !== void 0) {
				if (typeof reason !== "string") throw new SocietyError("INVALID_INPUT", "reason 必须是字符串");
				const trimmed = reason.trim();
				if (trimmed.length > REASON_MAX) throw new SocietyError("INVALID_INPUT", `reason 超过 ${REASON_MAX} 个字符`);
				retiredReason = trimmed === "" ? void 0 : trimmed;
			}
			return enqueue(async () => {
				const index = await readIndex();
				const row = index.members[id];
				if (row === void 0) throw new SocietyError("NOT_FOUND", `成员不存在: ${id}`);
				if (row.phase === "retired") return row;
				await guard?.(row);
				const shard = await readShard(row.projectDir, row.rootSessionId);
				const snapshot$1 = cloneShard(shard);
				const retired = {
					...row,
					phase: "retired",
					retiredAt: now()
				};
				if (retiredReason !== void 0) retired.retiredReason = retiredReason;
				shard.members[id] = retired;
				index.members[id] = retired;
				await commit(shard, index, snapshot$1);
				return retired;
			});
		},
		async get(childId) {
			if (typeof childId !== "string" || childId === "") return void 0;
			return (await readIndex()).members[childId];
		},
		async listByWorkspace(rootSessionId) {
			return listByWorkspace(rootSessionId);
		},
		async listActiveByWorkspace(rootSessionId) {
			return (await listByWorkspace(rootSessionId)).filter((row) => row.phase === "active");
		},
		async listAll() {
			return sortBindings(Object.values((await readIndex()).members));
		}
	};
}

//#endregion
//#region src/entry.ts
/** 插件名：必须恰好等于包名（裸包名行同时是宿主根服务行）。 */
const name = "@goodjin2/dsh-agent-society";
const inject = [];
const Config = Schema.object({
	dataDir: Schema.string().default(""),
	projectDir: Schema.string().default("")
});
function isSubagentsFace(value) {
	const face = value;
	return face !== null && face !== void 0 && typeof face.startActivation === "function" && typeof face.sendMessage === "function";
}
function isSessionQueryFace(value) {
	const face = value;
	return face !== null && face !== void 0 && typeof face.readSurface === "function";
}
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
/** 清空在线 Root 句柄表。SessionLifecycle 目前未声明 clearRootHandles（句柄表随实例回收），
*  有这个方法就调，没有就跳过——卸载纪律：不给下一个 apply 留活引用。 */
function dropRootHandles(lifecycle) {
	const candidate = lifecycle;
	try {
		candidate.clearRootHandles?.();
	} catch (error) {
		console.warn(`[dsh-agent-society] 清空 Root 句柄表失败: ${messageOf(error)}`);
	}
}
function apply(ctx, rawConfig) {
	const config = rawConfig ?? {};
	const dataDir = typeof config.dataDir === "string" && config.dataDir.trim() !== "" ? config.dataDir.trim() : join(homedir(), ".dsh", "agent-society");
	const defaultProjectDir = typeof config.projectDir === "string" ? config.projectDir.trim() : "";
	const identityQueue = createWriteQueue();
	const roles = createRoleStore(dataDir, { queue: identityQueue });
	const workspaces = createWorkspaceStore(dataDir, { queue: identityQueue });
	const team = createTeamRegistry(dataDir, { queue: identityQueue });
	let subagentsFace;
	let sessionQueryFace;
	const lifecycle = createSessionLifecycle({
		subagents: () => {
			if (subagentsFace !== void 0) return subagentsFace;
			let live;
			try {
				live = ctx.get?.("subagents");
			} catch {
				live = void 0;
			}
			if (isSubagentsFace(live)) {
				subagentsFace = live;
				return live;
			}
		},
		sessionQuery: () => {
			if (sessionQueryFace !== void 0) return sessionQueryFace;
			let live;
			try {
				live = ctx.get?.("sessionQuery");
			} catch {
				live = void 0;
			}
			if (isSessionQueryFace(live)) {
				sessionQueryFace = live;
				return live;
			}
		}
	});
	const service = {
		dataDir,
		workspaces,
		team,
		roles,
		lifecycle,
		defaultProjectDir
	};
	const ctxAny = ctx;
	const globalRoot = ctxAny[Symbol.for("cordis.root")];
	const staticRoot = Context.root;
	const staticRootValue = staticRoot !== void 0 ? ctxAny[staticRoot] : void 0;
	let legacyRoot;
	try {
		legacyRoot = ctx.root;
	} catch {
		legacyRoot = void 0;
	}
	const rootCtx = globalRoot ?? staticRootValue ?? legacyRoot ?? ctx;
	const released = typeof rootCtx?.provide === "function" ? rootCtx.provide("agentSociety", service) : ctx.provide("agentSociety", service);
	const disposeService = typeof released === "function" ? released : () => {};
	const fibers = [];
	const track = (fiber) => {
		if (typeof fiber === "object" && fiber !== null) fibers.push(fiber);
	};
	track(ctx.inject?.(["subagents"], (child) => {
		const subagents = child.subagents;
		if (isSubagentsFace(subagents)) subagentsFace = subagents;
		const injected = subagents;
		child.effect?.(() => () => {
			if (subagentsFace === injected) subagentsFace = void 0;
		});
	}));
	track(ctx.inject?.(["sessionQuery"], (child) => {
		const sessionQuery = child.sessionQuery;
		if (isSessionQueryFace(sessionQuery)) sessionQueryFace = sessionQuery;
		const injected = sessionQuery;
		child.effect?.(() => () => {
			if (sessionQueryFace === injected) sessionQueryFace = void 0;
		});
	}));
	return () => {
		for (const fiber of fibers) try {
			const result = fiber.dispose?.();
			if (result !== void 0 && typeof result.then === "function") result.catch(() => {});
		} catch (error) {
			console.warn(`[dsh-agent-society] 释放注入 fiber 失败: ${messageOf(error)}`);
		}
		dropRootHandles(lifecycle);
		try {
			disposeService();
		} catch (error) {
			console.warn(`[dsh-agent-society] 撤销根服务失败: ${messageOf(error)}`);
		}
		subagentsFace = void 0;
		sessionQueryFace = void 0;
	};
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=entry.js.map