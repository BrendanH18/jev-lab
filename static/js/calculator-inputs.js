// Parse a decimal entered in a calculator. Blank strings, hexadecimal and infinities are unavailable.
export function toNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value ?? "").trim();
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

export function formatValue(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "—";
  if (typeof value !== "number") return String(value);
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  const magnitude = Math.abs(value);
  if (magnitude >= 1000) return value.toFixed(1);
  if (magnitude >= 0.001) return String(Number(value.toPrecision(5)));
  return value.toExponential(3);
}

function readInput(input, raw) {
  const blank = raw == null || String(raw).trim() === "";
  if (input.type === "select") {
    const value = blank ? input.options[0][0] : String(raw);
    if (!input.options.some(([option]) => option === value))
      throw new Error(`${input.label}: choose one of the listed options.`);
    return value;
  }
  if (blank) {
    if (input.optional) return null;
    throw new Error(`${input.label} is required.`);
  }
  if (input.type === "textarea") return String(raw);
  const number = toNumber(raw);
  if (number === null) throw new Error(`${input.label} must be a number.`);
  if (input.type === "integer" && !Number.isInteger(number)) throw new Error(`${input.label} must be a whole number.`);
  if (input.min !== undefined && number < input.min) throw new Error(`${input.label} must be at least ${input.min}.`);
  if (input.max !== undefined && number > input.max) throw new Error(`${input.label} must be at most ${input.max}.`);
  return number;
}

export function runCalculator(calculator, values) {
  const params = Object.fromEntries(
    calculator.inputs.map((input) => {
      const value = values[input.name];
      return [input.name, readInput(input, value === undefined ? input.default : value)];
    }),
  );
  const result = calculator.compute(params);
  return Array.isArray(result) ? { rows: result } : result;
}
