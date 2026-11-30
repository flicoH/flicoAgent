const CRON_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
  '@every_minute': '* * * * *',
};

interface ParsedCronField {
  values: Set<number>;
  wildcard: boolean;
}

export interface ParsedCronExpression {
  raw: string;
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

function parseField(token: string, min: number, max: number, allowSevenAsZero = false): ParsedCronField {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error('Empty cron field');
  }

  const values = new Set<number>();
  const wildcard = trimmed === '*';

  const addValue = (v: number) => {
    const normalized = allowSevenAsZero && v === 7 ? 0 : v;
    if (!Number.isInteger(normalized) || normalized < min || normalized > max) {
      throw new Error(`Cron value ${v} out of range [${min}, ${max}]`);
    }
    values.add(normalized);
  };

  for (const part of trimmed.split(',')) {
    const segment = part.trim();
    if (!segment) {
      throw new Error(`Invalid cron segment in "${token}"`);
    }

    const slashParts = segment.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step "${segment}"`);
    }

    const rangeExpr = slashParts[0];
    const step = slashParts.length === 2 ? Number(slashParts[1]) : 1;
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`Invalid cron step "${slashParts[1]}"`);
    }

    if (rangeExpr === '*') {
      for (let v = min; v <= max; v += step) {
        addValue(v);
      }
      continue;
    }

    if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new Error(`Invalid cron range "${rangeExpr}"`);
      }
      const start = Number(bounds[0]);
      const end = Number(bounds[1]);
      const maxAllowed = allowSevenAsZero ? 7 : max;
      if (start < min || end > maxAllowed || start > end) {
        throw new Error(`Cron range "${rangeExpr}" out of bounds [${min}, ${maxAllowed}]`);
      }
      for (let v = start; v <= end; v += step) {
        addValue(v);
      }
      continue;
    }

    if (!/^\d+$/.test(rangeExpr)) {
      throw new Error(`Invalid cron token "${rangeExpr}"`);
    }
    const single = Number(rangeExpr);
    const maxAllowed = allowSevenAsZero ? 7 : max;
    if (single < min || single > maxAllowed) {
      throw new Error(`Cron value ${single} out of range [${min}, ${maxAllowed}]`);
    }
    if (slashParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        addValue(v);
      }
    } else {
      addValue(single);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${token}" matched no values`);
  }

  return { values, wildcard };
}

/**
 * 解析并校验标准 5 段 Cron 表达式（分 时 日 月 周）
 */
export function parseCronExpression(expression: string): ParsedCronExpression {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new Error('Cron expression must be a non-empty string');
  }
  const lowered = expression.trim().toLowerCase();
  const expanded = CRON_ALIASES[lowered] ?? expression.trim();
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields, got ${fields.length}`);
  }

  return {
    raw: expression.trim(),
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    dayOfMonth: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12),
    dayOfWeek: parseField(fields[4], 0, 6, true),
  };
}

export function validateCronExpression(expression: string): { valid: boolean; error?: string } {
  try {
    parseCronExpression(expression);
    return { valid: true };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 判断指定时间（精确到分钟）是否命中 Cron 表达式
 */
export function matchesCron(expression: string | ParsedCronExpression, date: Date): boolean {
  const parsed = typeof expression === 'string' ? parseCronExpression(expression) : expression;
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay();

  if (!parsed.minute.values.has(minute)) return false;
  if (!parsed.hour.values.has(hour)) return false;
  if (!parsed.month.values.has(month)) return false;

  // 标准 Vixie Cron 语义：若 dom 和 dow 均非通配符，则满足其一即触发
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return parsed.dayOfMonth.values.has(dom) || parsed.dayOfWeek.values.has(dow);
  }
  return parsed.dayOfMonth.values.has(dom) && parsed.dayOfWeek.values.has(dow);
}

/**
 * 计算下一次触发时间（在 afterDate 之后的下一个整分钟起最多向前探测 366 天）
 */
export function nextCronDate(expression: string | ParsedCronExpression, afterDate: Date = new Date()): Date | null {
  const parsed = typeof expression === 'string' ? parseCronExpression(expression) : expression;
  const cursor = new Date(afterDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxMinutes = 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    if (matchesCron(parsed, cursor)) {
      return cursor;
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}
