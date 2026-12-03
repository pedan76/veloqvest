export const ROUTE_MODES = [
  { id: 'bikelanes', label: 'Велодорожки', desc: 'Максимум велодорожек и тихих улиц' },
  { id: 'comfortable', label: 'Комфортный', desc: 'Баланс велодорожек, рельефа и дистанции' },
  { id: 'fast', label: 'Быстрый', desc: 'Короткий и скоростной маршрут для опытных' }
]

export const BIKE_TYPES = [
  {
    group: 'Популярные категории', options: [
      'Горный MTB',
      'Городской',
      'Гравийный',
      'Шоссейный',
      'Электровелосипед',
      'Складной',
      'Гибрид',
      'BMX'
    ]
  },
  {
    group: 'Популярные бренды в Бишкеке', options: [
      'Giant Escape / ATX / Talon',
      'Merida Big.Nine / Crossway',
      'Trek Marlin / FX',
      'Trinx M100 / Majestic',
      'Format / Forward',
      'Author / Kellys',
      'Cube Aim / Nature',
      'Specialized Rockhopper / Sirrus',
      'Scott Aspect / Sub Cross',
      'Другой велосипед'
    ]
  }
]

export const BISHKEK = [42.8746, 74.5698]

export const POPULAR_ROUTES = [
  {
    id: 'flagpole_mountain',
    title: 'Горный флагшток Боз-Болток',
    badge: 'Горы · 1200 м',
    coords: [42.7483, 74.5950],
    diff: 'Сложный',
    elevationGain: '+410 м',
    theme: 'mountain'
  },
  {
    id: 'bishkek_arena',
    title: 'Bishkek Arena',
    badge: 'Стадион · Орок',
    coords: [42.8120, 74.5120],
    diff: 'Средний',
    elevationGain: '+85 м',
    theme: 'stadium'
  }
]

export const BIKE_LANE_KEYWORDS = [
  'токомбаев', 'масалиев', 'южная', 'айтматов', 'мира',
  'байтик', 'баатыр', 'абдрахманов', 'советск', 'чуй',
  'эркиндик', 'дзержинск', 'токтогул', 'ынтымак', 'здоровь',
  'парк', 'манас', 'медеров'
]

