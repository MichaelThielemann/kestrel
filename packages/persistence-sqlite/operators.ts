type Op = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "like";

/** The SQL of each operator a filter can name. */
export const OPERATORS: Readonly<Record<Op, string>> = {
  eq: "=",
  ne: "!=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  in: "IN",
  like: "LIKE",
};

/** Whether a filter can name `key` as an operator. */
export function isOperator(key: string): key is Op {
  return Object.hasOwn(OPERATORS, key);
}

/** Whether the value a filter gives for a field is a condition, an object with one operator as its only key, and not a value to compare with. */
export function isCondition(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] !== undefined && isOperator(keys[0]);
}
