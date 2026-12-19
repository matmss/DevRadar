// src/services/nearbyList.js: what the map screen's list shows and in which order (spec
// dev/docs/12-nearby-list-spec.md, Q2: nearest first from the search centre, ties by name).
const {
  NEARBY_MESSAGES,
  bioOf,
  displayNameOf,
  distanceKm,
  profileAccessibilityLabel,
  resultCountMessage,
  rowAccessibilityLabel,
  sortNearestFirst,
  techsTextOf,
} = require('../../../mobile/src/services/nearbyList');

const CENTRE = { latitude: -23.5505, longitude: -46.6333 };

/** A dev at [longitude, latitude], as /search and the pushes send it. */
const dev = (id, coordinates, extra = {}) => ({
  _id: id,
  github_username: id,
  name: id,
  bio: '',
  techs: ['ReactJS'],
  location: { type: 'Point', coordinates },
  ...extra,
});

describe('distanceKm', () => {
  it('is 0 for the same point and symmetric', () => {
    expect(distanceKm(CENTRE, CENTRE)).toBe(0);
    const other = { latitude: -22.9068, longitude: -43.1729 };
    expect(distanceKm(CENTRE, other)).toBeCloseTo(distanceKm(other, CENTRE), 9);
  });

  it('uses MongoDB\'s 2dsphere radius (6378.1 km), like the backend: one degree of latitude is about 111.32 km', () => {
    const km = distanceKm({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 });
    expect(km).toBeCloseTo((6378.1 * Math.PI) / 180, 6);
  });

  it('São Paulo to Rio de Janeiro is about 361 km', () => {
    expect(distanceKm(CENTRE, { latitude: -22.9068, longitude: -43.1729 })).toBeGreaterThan(355);
    expect(distanceKm(CENTRE, { latitude: -22.9068, longitude: -43.1729 })).toBeLessThan(365);
  });
});

describe('sortNearestFirst', () => {
  const near = dev('near', [-46.634, -23.551]);
  const mid = dev('mid', [-46.64, -23.56]);
  const far = dev('far', [-46.7, -23.6]);

  it('orders by distance from the centre, nearest first, and leaves the input alone', () => {
    const input = [far, near, mid];
    expect(sortNearestFirst(input, CENTRE).map(d => d._id)).toEqual(['near', 'mid', 'far']);
    expect(input.map(d => d._id)).toEqual(['far', 'near', 'mid']);
  });

  it('measures from the given centre, not the device', () => {
    const centre = { latitude: -23.6, longitude: -46.7 };
    expect(sortNearestFirst([near, mid, far], centre).map(d => d._id)).toEqual(['far', 'mid', 'near']);
  });

  it('breaks distance ties by the shown name (any letter case, accents as base letters), then by _id', () => {
    const at = [-46.64, -23.56];
    const list = [
      dev('z9', at, { name: 'bruno' }),
      dev('b2', at, { name: 'Álvaro' }),
      dev('a1', at, { name: 'Ana' }),
      dev('c3', at, { name: '' }), // "Dev sem nome"
      dev('a0', at, { name: 'Ana' }),
    ];
    expect(sortNearestFirst(list, CENTRE).map(d => d._id)).toEqual(['b2', 'a0', 'a1', 'z9', 'c3']);
  });

  it('puts a dev without a usable position last, and sorts by name without a centre', () => {
    const broken = { ...dev('broken', [0, 0]), location: { coordinates: [NaN, 1] } };
    expect(sortNearestFirst([broken, far, near], CENTRE).map(d => d._id)).toEqual(['near', 'far', 'broken']);
    expect(sortNearestFirst([mid, far, near], null).map(d => d._id)).toEqual(['far', 'mid', 'near']);
  });

  it('a non-string name does not break the sort', () => {
    const list = [dev('n1', [-46.64, -23.56], { name: 42 }), dev('n2', [-46.64, -23.56], { name: 'Ana' })];
    expect(sortNearestFirst(list, CENTRE).map(d => d._id)).toEqual(['n1', 'n2']);
  });

  it('sorts 200 devs', () => {
    const many = Array.from({ length: 200 }, (_, i) => dev(`d${i}`, [-46.6333 + (i % 2 ? 1 : -1) * i * 0.0004, -23.5505]));
    const sorted = sortNearestFirst(many, CENTRE);
    expect(sorted).toHaveLength(200);
    expect(sorted[0]._id).toBe('d0');
    for (let i = 1; i < sorted.length; i++) {
      const position = (d) => ({ latitude: d.location.coordinates[1], longitude: d.location.coordinates[0] });
      expect(distanceKm(CENTRE, position(sorted[i]))).toBeGreaterThanOrEqual(distanceKm(CENTRE, position(sorted[i - 1])));
    }
  });
});

describe('row text', () => {
  it('shows the callout\'s name fallback and techs', () => {
    expect(displayNameOf({ name: 'Ana' })).toBe('Ana');
    expect(displayNameOf({ name: '' })).toBe('Dev sem nome');
    expect(displayNameOf({ name: null })).toBe('Dev sem nome');
    expect(displayNameOf({})).toBe('Dev sem nome');
    expect(techsTextOf({ techs: ['ReactJS', 'Go'] })).toBe('ReactJS, Go');
    expect(techsTextOf({ techs: [] })).toBe('');
    expect(techsTextOf({})).toBe('');
  });

  it('has a bio only when there is one', () => {
    expect(bioOf({ bio: 'Hi' })).toBe('Hi');
    expect(bioOf({ bio: '' })).toBeNull();
    expect(bioOf({ bio: '   ' })).toBeNull();
    expect(bioOf({ bio: null })).toBeNull();
    expect(bioOf({})).toBeNull();
  });

  it('reads name, techs, bio and profile state in that order', () => {
    expect(rowAccessibilityLabel({ name: 'Ana', github_username: 'ana', techs: ['ReactJS', 'Go'], bio: 'Front-end' }))
      .toBe('Ana. Techs: ReactJS, Go. Front-end. Perfil do GitHub disponível');
    expect(rowAccessibilityLabel({ name: '', github_username: 'ana', techs: ['Go'] }))
      .toBe('Dev sem nome. Techs: Go. Perfil do GitHub disponível');
    expect(rowAccessibilityLabel({ name: 'Ana', github_username: 'ana', techs: [] }))
      .toBe('Ana. Nenhuma tech informada. Perfil do GitHub disponível');
  });

  it('says the profile is unavailable for a displaced or invalid login', () => {
    expect(rowAccessibilityLabel({ name: 'Dan', github_username: '_stale_g1', github_username_stale: true, techs: ['Go'] }))
      .toBe('Dan. Techs: Go. Perfil do GitHub indisponível');
    expect(rowAccessibilityLabel({ name: 'Dan', github_username: 'gaearon', github_username_stale: true, techs: ['Go'] }))
      .toBe('Dan. Techs: Go. Perfil do GitHub indisponível');
    expect(rowAccessibilityLabel({ name: 'Dan', github_username: '../orgs/x', techs: ['Go'] }))
      .toBe('Dan. Techs: Go. Perfil do GitHub indisponível');
  });

  it('labels the profile button with the name', () => {
    expect(profileAccessibilityLabel({ name: 'Ana' })).toBe('Ver perfil de Ana no GitHub');
    expect(profileAccessibilityLabel({ name: '' })).toBe('Ver perfil de Dev sem nome no GitHub');
    // The visible text is part of the name (WCAG 2.5.3 Label in Name, QA-N17-2).
    expect(profileAccessibilityLabel({ name: 'Ana' }).startsWith(NEARBY_MESSAGES.openProfile)).toBe(true);
  });

  it('has the decided texts (spec Q1, Q3)', () => {
    expect(NEARBY_MESSAGES.showList).toBe('Ver lista');
    expect(NEARBY_MESSAGES.showMap).toBe('Ver mapa');
    expect(NEARBY_MESSAGES.empty).toBe('Nenhum dev encontrado por aqui. Tente outras techs ou outra região.');
    expect(NEARBY_MESSAGES.noProfile).toBe('Perfil do GitHub indisponível');
  });
});

describe('resultCountMessage', () => {
  it.each([
    [0, 'Nenhum dev encontrado'],
    [1, '1 dev encontrado'],
    [2, '2 devs encontrados'],
    [200, '200 devs encontrados'],
  ])('%i: "%s"', (count, message) => {
    expect(resultCountMessage(count)).toBe(message);
  });
});
