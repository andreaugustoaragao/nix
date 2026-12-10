// Silent, generic style sample. Replace this content with the current story.
window.PROJECT = {
  sample: true,
  label: 'AVAYA INFINITY',
  duration: 24,
  fps: 30,
  audio: null,
  captions: [],
  scenes: [
    {kind: 'title', start: 0, end: 6, eyebrow: 'A CLEARER PERSPECTIVE',
      title: ['Make the complex', 'clear.'], subtitle: 'One idea. A clear explanation.', infinity: true},
    {kind: 'feature', start: 6, end: 13, eyebrow: 'SHOW THE DETAIL',
      title: ['Keep the useful', 'part in focus.'],
      subtitle: 'Give each idea room to land.', image: null,
      caption: 'Illustrative content · replace with relevant evidence'},
    {kind: 'flow', start: 13, end: 19, eyebrow: 'CONNECT THE STORY',
      title: ['Let the explanation unfold.'], subtitle: 'Context. Action. Result.',
      steps: [
        {label: 'Context', detail: 'Start with a clear question.'},
        {label: 'Action', detail: 'Show the meaningful change.'},
        {label: 'Result', detail: 'Make the outcome visible.'}
      ]},
    {kind: 'closing', start: 19, end: 24, eyebrow: 'A SIMPLE TAKEAWAY',
      title: ['Ideas worth', 'understanding.'], subtitle: 'Clarity, with a little movement.'}
  ]
};
