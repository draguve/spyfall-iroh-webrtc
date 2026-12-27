export const PRESETS = {
  SpyFall: [
    "Aquarium", "Botanical garden", "Train station", "Mountain lodge",
    "Planetarium", "Public library", "Night market", "Film studio",
    "Lighthouse", "Ice rink", "Ferry terminal", "Rooftop garden",
  ],
  SpyFall2: [
    "Community theater", "Makerspace", "Observatory", "Climbing gym",
    "Radio station", "Orchard", "Boardwalk arcade", "Ceramics workshop",
    "Underground market", "Weather station", "Book fair", "Clock tower",
  ],
};

export const DEFAULT_SETTINGS = { preset: "SpyFall", minutes: 8, characterRoles: true, locations: PRESETS.SpyFall };

export function locationLabel(value) {
  return typeof value === "string" && value.trim() === value && !!value && value.length <= 48;
}

export function validLocations(locations) {
  return Array.isArray(locations) && locations.length >= 1 && locations.length <= 40
    && locations.every(locationLabel)
    && new Set(locations.map(value => value.toLowerCase())).size === locations.length;
}

export function validSettings(settings) {
  return settings && typeof settings.preset === "string" && settings.preset.length >= 1 && settings.preset.length <= 24
    && (settings.characterRoles === undefined || typeof settings.characterRoles === "boolean")
    && Number.isInteger(settings.minutes) && settings.minutes >= 1 && settings.minutes <= 60
    && validLocations(settings.locations);
}

const LOCATION_ROLES = {
  "Aquarium": ["Water-quality technician", "Seahorse keeper", "Tank-window diver"],
  "Botanical garden": ["Orchid curator", "Seed librarian", "Greenhouse engineer"],
  "Train station": ["Platform announcer", "Lost-property clerk", "Signals apprentice"],
  "Mountain lodge": ["Gear-drying attendant", "Trail mapper", "Lodge baker"],
  "Planetarium": ["Dome projectionist", "Telescope technician", "Night-sky presenter"],
  "Public library": ["Book repairer", "Storytime volunteer", "Archive photographer"],
  "Night market": ["Lantern seller", "Tea brewer", "Stall coordinator"],
  "Film studio": ["Sound recorder", "Prop buyer", "Script supervisor"],
  "Lighthouse": ["Beacon electrician", "Fog-signal technician", "Coastal surveyor"],
  "Ice rink": ["Ice resurfacer", "Skate sharpener", "Show choreographer"],
  "Ferry terminal": ["Gangway attendant", "Weather dispatcher", "Freight clerk"],
  "Rooftop garden": ["Compost steward", "Irrigation technician", "Pollinator monitor"],
  "Community theater": ["Costume mender", "Lighting operator", "Voice coach"],
  "Makerspace": ["Laser-cutter operator", "Safety mentor", "Electronics repairer"],
  "Observatory": ["Mirror technician", "Data archivist", "Night operator"],
  "Climbing gym": ["Route setter", "Harness inspector", "Belay instructor"],
  "Radio station": ["Traffic reporter", "Jingle producer", "Broadcast engineer"],
  "Orchard": ["Grafting specialist", "Cider presser", "Harvest forecaster"],
  "Boardwalk arcade": ["Token changer", "Pinball technician", "Prize buyer"],
  "Ceramics workshop": ["Kiln operator", "Glaze tester", "Clay recycler"],
  "Underground market": ["Repair vendor", "Tunnel guide", "Lantern keeper"],
  "Weather station": ["Balloon launcher", "Rain-gauge technician", "Forecast editor"],
  "Book fair": ["Map seller", "Guest wrangler", "Reading-stage host"],
  "Clock tower": ["Bell tuner", "Gear machinist", "Tower guide"],
};

const FLEXIBLE_ROLES = [
  "First-time visitor", "Shift supervisor", "Delivery courier", "Photographer",
  "Maintenance worker", "Trainee", "Event volunteer", "Site historian", "Inspector",
];

export function characterPool(location) {
  return [...(Object.hasOwn(LOCATION_ROLES, location) ? LOCATION_ROLES[location] : []), ...FLEXIBLE_ROLES];
}
