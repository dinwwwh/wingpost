/**
 * What a short text post on Facebook can stand on: a colour, by Facebook's own number. Facebook has
 * no list of these. `css` is close to what it shows, for the preview.
 */
export const BACKGROUNDS = {
  'blue': { name: 'Blue', id: '1365883126823705', css: '#1877f2' },
  'purple': { name: 'Purple', id: '106018623298955', css: '#c600ff' },
  'magenta': { name: 'Magenta', id: '219266485227663', css: '#d1006c' },
  'red': { name: 'Red', id: '1903718606535395', css: '#e2013b' },
  'dark-red': { name: 'Dark red', id: '1289741387813798', css: '#8c0a1f' },
  'black': { name: 'Black', id: '1881421442117417', css: '#111111' },
  'dark-grey': {
    name: 'Dark grey',
    id: '122708641613922',
    css: 'linear-gradient(135deg, #5a6370, #111111)',
  },
  'red-to-blue': {
    name: 'Red to blue',
    id: '249307305544279',
    css: 'linear-gradient(135deg, #ff0047, #2c34c7)',
  },
  'purple-to-magenta': {
    name: 'Purple to magenta',
    id: '1777259169190672',
    css: 'linear-gradient(135deg, #5d3fda, #fc36fd)',
  },
  'sunset': {
    name: 'Sunset',
    id: '303063890126415',
    css: 'linear-gradient(135deg, #f7a531, #f0503c, #d62f7c)',
  },
} as const
export type Background = keyof typeof BACKGROUNDS
export const BACKGROUND_NAMES = Object.keys(BACKGROUNDS) as [Background, ...Background[]]
/** On longer text, Facebook leaves the background off. */
export const BACKGROUND_MAX = 130
