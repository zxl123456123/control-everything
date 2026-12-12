/* Resolve the published event from the same local snapshot used by the HTTP routes. */
window.readHotStory = async function readHotStory(story) {
  const response = await fetch("/hot-story-data.json", { mode: "same-origin" });
  if (!response.ok) throw new Error("Hot story snapshot unavailable");
  const snapshot = await response.json();
  const event = snapshot.events[story.id];
  if (!event) throw new Error("Unknown hot story");

  const hour = 3600000;
  const end = Math.floor(Date.parse(snapshot.computedAt) / hour) * hour;
  const series = event.hours.map((value, i) => ({
    at: new Date(end - (event.hours.length - 1 - i) * hour).toISOString(),
    value,
  }));
  const first = event.hours[0];
  const last = event.hours.at(-1);
  let peak;
  for (const point of series) {
    if (Number.isFinite(point.value) && (!peak || point.value > peak.value)) peak = point;
  }
  const historicalPeak = Number.isFinite(event.peak);
  return {
    ...event,
    overview: event.overview ?? [story.summary],
    timeNote: "报道按北京时间显示。",
    heat: {
      current: story.heat,
      participants48h: story.total,
      newParticipants6h: event.newParticipants6h,
      peak: historicalPeak ? event.peak : peak?.value,
      peakAt: historicalPeak ? event.peakAt : peak?.at,
      peakLabel: historicalPeak ? "最高热度" : "图示时段最高",
      change24h: Number.isFinite(first) && first > 0 && Number.isFinite(last)
        ? Math.round(100 * (last - first) / first) : null,
      series,
      note: "曲线取自 11 月 30 日 09:45 的榜单快照，记录最近 24 小时的整点热度。空缺表示该小时缺少可比较的记录。",
    },
  };
};
