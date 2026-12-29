export interface ChartGroupFields {
  id: number;
  designer_guess_group?: string;
  source_submission_type: string;
  source_submission_id?: number | null;
}

/** Levels of one submission share a designer-guess group; same-title charts from different people stay separate. */
export function chartGroupIdentity(chart: ChartGroupFields): string {
  if (chart.designer_guess_group) return chart.designer_guess_group;
  if (chart.source_submission_id != null) {
    return `submission:${chart.source_submission_type}:${chart.source_submission_id}`;
  }
  return `chart:${chart.id}`;
}

export function compareChartLevels(first: string, second: string): number {
  const pattern = /^(\d+(?:\.\d+)?)(\+?)$/;
  const firstMatch = pattern.exec(first.trim());
  const secondMatch = pattern.exec(second.trim());
  if (firstMatch && secondMatch) {
    const numericDifference = Number(firstMatch[1]) - Number(secondMatch[1]);
    if (numericDifference) return numericDifference;
    return Number(Boolean(firstMatch[2])) - Number(Boolean(secondMatch[2]));
  }
  return first.localeCompare(second, "zh-CN", { numeric: true });
}
