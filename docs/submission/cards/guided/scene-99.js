// dev test scene (old-cut frame)
window.SCENE = { title: 'Jira', sub: 'Airspace project page', shots: [{ src: 'dev-overlaps.png', at: 0 }], steps: [
  { at: 0.3, panel: 'team', until: 3.2 },
  { at: 3.4, focus: [525, 385, 1320, 325], label: 'Radar: who is changing what, right now', sub: 'Three AI agents and one human, each on their own branch', color: 'accent' },
  { at: 6.2, focus: [525, 915, 1320, 75], pill: 'HIGH', label: 'Two agents, the same lines of retry.js', color: 'high' },
] };
