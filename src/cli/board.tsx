export function orderBoardPrs<T extends { pr: { state: string | null; created_at: string }; view: { session: { status: string } } }>(rows: T[], attention: (row: T) => boolean): T[] {
  return rows.filter(row => (row.pr.state === "open" || row.pr.state === "draft") && row.view.session.status !== "on_hold").sort((a, b) => Number(attention(b)) - Number(attention(a)) || b.pr.created_at.localeCompare(a.pr.created_at));
}
