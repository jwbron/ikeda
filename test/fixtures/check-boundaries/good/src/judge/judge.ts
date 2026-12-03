import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Mode } from "../state/modes.ts";
import { verdict } from "./verdict.ts";
export const schema = Type.String();
export const check = (value: unknown, _mode: Mode) => Value.Check(schema, value);
export { verdict };
