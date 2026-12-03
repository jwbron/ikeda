// JSONC to JSON: removes line and block comments and trailing commas outside strings, then parses.
// Kept free of imports so the launcher can run it with node's type stripping (launcher/pi-env.ts).

/** Parses JSON with comments and trailing commas. Throws SyntaxError on malformed input. */
export function parseJsonc(text: string): unknown {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		const next = text[i + 1];
		if (c === '"') {
			const start = i;
			i++;
			while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
			if (i >= text.length) throw new SyntaxError("unterminated string");
			i++;
			out += text.slice(start, i);
		} else if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (c === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) throw new SyntaxError("unterminated block comment");
			out += " ";
			i = end + 2;
		} else {
			out += c;
			i++;
		}
	}
	const json = dropTrailingCommas(out);
	const value: unknown = JSON.parse(json);
	const duplicates = duplicateKeys(json);
	if (duplicates.length > 0) throw new SyntaxError(`duplicate key ${duplicates.join(", ")}`);
	return value;
}

/**
 * Keys that appear twice in one object. JSON.parse keeps the last silently, which would let a later line override
 * an earlier one unnoticed. Runs on text JSON.parse accepted, so the scan can be simple.
 */
function duplicateKeys(json: string): string[] {
	const found: string[] = [];
	const stack: (Set<string> | undefined)[] = [];
	let i = 0;
	while (i < json.length) {
		const c = json[i];
		if (c === "{") stack.push(new Set());
		else if (c === "[") stack.push(undefined);
		else if (c === "}" || c === "]") stack.pop();
		else if (c === '"') {
			const start = i;
			i++;
			while (json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
			const key = JSON.parse(json.slice(start, i + 1)) as string;
			let j = i + 1;
			while (/\s/.test(json[j] ?? "")) j++;
			const keys = stack[stack.length - 1];
			if (json[j] === ":" && keys) {
				if (keys.has(key)) found.push(JSON.stringify(key));
				keys.add(key);
			}
		}
		i++;
	}
	return found;
}

/** Removes a comma followed only by whitespace and a closing bracket, outside strings. */
function dropTrailingCommas(json: string): string {
	let out = "";
	let i = 0;
	while (i < json.length) {
		const c = json[i];
		if (c === '"') {
			const start = i;
			i++;
			while (i < json.length && json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
			i++;
			out += json.slice(start, i);
			continue;
		}
		if (c === ",") {
			let j = i + 1;
			while (j < json.length && /\s/.test(json[j] ?? "")) j++;
			if (json[j] === "}" || json[j] === "]") {
				i++;
				continue;
			}
		}
		out += c;
		i++;
	}
	return out;
}
