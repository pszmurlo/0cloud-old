// Concept vocabulary used for zero-shot auto-tagging and naming clusters.
// Embedded once on-device with CLIP's text tower and cached in SQLite.
export const VOCAB = [
  // design & references
  'typography', 'poster design', 'logo', 'brand identity', 'user interface', 'mobile app screen', 'website layout',
  'dashboard', 'wireframe', 'sketch', 'illustration', 'vector art', 'pattern', 'gradient', 'abstract art', '3d render',
  'packaging design', 'book cover', 'magazine spread', 'infographic', 'chart', 'diagram', 'icon set', 'mood board',
  'color palette', 'minimalism', 'brutalism', 'retro style', 'neon lights', 'glassmorphism', 'collage', 'painting',
  'watercolor', 'line drawing', 'pixel art', 'comic', 'anime', 'calligraphy', 'lettering', 'signage',
  // documents
  'document', 'invoice', 'receipt', 'contract', 'letter', 'presentation slide', 'spreadsheet', 'handwritten notes',
  'screenshot', 'code', 'map', 'ticket', 'menu', 'form', 'certificate', 'resume', 'research paper', 'whiteboard',
  // places
  'architecture', 'interior design', 'living room', 'kitchen', 'bedroom', 'office', 'city street', 'skyline',
  'bridge', 'building facade', 'church', 'museum', 'shop', 'cafe', 'restaurant', 'airport', 'train', 'road',
  // nature
  'landscape', 'mountains', 'forest', 'beach', 'ocean', 'lake', 'river', 'desert', 'snow', 'sky', 'clouds',
  'sunset', 'night sky', 'flowers', 'plants', 'trees', 'leaves', 'garden', 'field', 'waterfall', 'rocks',
  // living things
  'portrait', 'selfie', 'group of people', 'child', 'baby', 'wedding', 'party', 'concert', 'crowd', 'fashion',
  'dog', 'cat', 'bird', 'horse', 'fish', 'insect', 'wildlife',
  // objects
  'food', 'dessert', 'coffee', 'drinks', 'fruit', 'vegetables', 'car', 'bicycle', 'motorcycle', 'boat', 'airplane',
  'furniture', 'chair', 'lamp', 'shoes', 'clothing', 'jewelry', 'watch', 'phone', 'laptop', 'camera', 'headphones',
  'books', 'toys', 'tools', 'product photo', 'texture', 'fabric', 'wood', 'metal', 'concrete', 'paper',
  // activities & moods
  'sports', 'football', 'running', 'cycling', 'swimming', 'hiking', 'skiing', 'gym', 'yoga', 'travel', 'cooking',
  'music', 'dance', 'reading', 'working', 'meeting', 'celebration', 'holiday', 'christmas',
  'black and white', 'vintage', 'cozy', 'dark and moody', 'bright and colorful', 'pastel colors', 'golden hour',
  'macro close-up', 'aerial view', 'symmetry', 'shadows', 'reflection', 'motion blur', 'long exposure',
  // audio-ish / spoken topics (matched against transcripts)
  'voice memo', 'idea', 'todo list', 'shopping list', 'reminder', 'project plan', 'interview', 'lecture',
];

export const promptFor = (w: string) => `a photo of ${w}`;
