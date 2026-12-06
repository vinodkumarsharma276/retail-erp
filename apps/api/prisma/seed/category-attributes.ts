/**
 * Specification fields for the product types that had none.
 *
 * Importing purchase registers created a category per unfamiliar product and
 * gave it no attributes, so the Add Product form asked for nothing beyond the
 * fields every product has. Thirty categories were in that state, several of
 * them the shop's busiest — 47 distinct fans, 37 irons, 29 almirahs.
 *
 * Every field below was taken from how this shop's own suppliers write their
 * item names, not from what these products might generally have:
 *
 *   POLY-FATHSST022P 400MM16T AERY PLUS HS CW TABLE FAN   sweep, type
 *   HAVELLS DRY IRON PRESSA PEACH 1100W                   type, wattage
 *   LIV-RO ALLURA-PREMIA (RO+UV+UF+COPPER)                purification stages
 *   GLEN CHIMNEY COOKER HOOD 6058 ... 60CM 1200M3         width, suction
 *   VOLTAS 7.0KG SAWM WTT70DLIM/BRSSWH5POD                capacity
 *   LIV COOKTOP LUNA 2 BURNER                             burners
 *
 * Two rules throughout:
 *
 *   Brand, model number, serial number and colour are NOT here. They are
 *   columns on every product already, shown on every form whatever its
 *   category — a `brand` attribute only duplicates one, which is why the
 *   form hides the attributes section when brand is all a category has.
 *
 *   Nothing is required. A register often does not say a geyser's capacity,
 *   and a required field would block the import or force a guess. Tighten a
 *   field in Category Manager once the data is reliably there.
 *
 * Names are reused from the seeded categories wherever the same thing is
 * meant — capacity_litres, star_rating, material, screen_size — so a report
 * can group across categories.
 *
 * Idempotent: an attribute already on a category is left exactly as it is.
 *
 *   npx tsx prisma/seed/category-attributes.ts [tenant-slug]
 *   npx tsx prisma/seed/category-attributes.ts [tenant-slug] --apply
 */
import { PrismaClient, type FormFieldType } from '@prisma/client';

const APPLY = process.argv.includes('--apply');
const TENANT_SLUG = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'vn';

interface AttrSpec {
  name: string;
  label: string;
  type: FormFieldType;
  options?: string[];
}

/** Keyed by category name; a name under a parent is written "Parent > Child". */
const ATTRIBUTES: Record<string, AttrSpec[]> = {
  Fan: [
    { name: 'fan_type', label: 'Type', type: 'select', options: ['Ceiling', 'Table', 'Pedestal', 'Wall', 'Exhaust', 'Fresh Air', 'Tower'] },
    { name: 'sweep_mm', label: 'Sweep (mm)', type: 'select', options: ['200', '230', '300', '400', '450', '600', '900', '1200', '1400'] },
    { name: 'wattage', label: 'Power (W)', type: 'number' },
    { name: 'bldc', label: 'BLDC motor', type: 'checkbox' },
  ],
  'Small Appliances > Iron': [
    { name: 'iron_type', label: 'Type', type: 'select', options: ['Dry', 'Steam'] },
    { name: 'wattage', label: 'Power (W)', type: 'number' },
    { name: 'soleplate', label: 'Soleplate', type: 'select', options: ['Non-stick', 'Teflon', 'Ceramic', 'Stainless Steel'] },
  ],
  'Furniture > Wardrobe': [
    { name: 'material', label: 'Material', type: 'select', options: ['Steel', 'Wood', 'Engineered Wood'] },
    { name: 'doors', label: 'Doors', type: 'select', options: ['1', '2', '3', '4'] },
    { name: 'with_locker', label: 'Has a locker', type: 'checkbox' },
  ],
  'Small Appliances > Mixer Grinder': [
    { name: 'wattage', label: 'Power (W)', type: 'number' },
    { name: 'jars', label: 'Jars', type: 'select', options: ['1', '2', '3', '4', '5'] },
  ],
  'Sewing Machine': [
    { name: 'machine_type', label: 'Type', type: 'select', options: ['Manual', 'Electric', 'Composite', 'Industrial'] },
    { name: 'with_hand_attachment', label: 'Hand attachment (HA)', type: 'checkbox' },
    { name: 'with_base_cover', label: 'Base cover (PBC)', type: 'checkbox' },
  ],
  Speaker: [
    { name: 'speaker_type', label: 'Type', type: 'select', options: ['Tower', 'Multimedia', 'Party', 'Soundbar', 'Portable'] },
    { name: 'output_watts', label: 'Output (W)', type: 'number' },
    { name: 'channels', label: 'Channels', type: 'select', options: ['1.0', '2.0', '2.1', '4.1', '5.1'] },
    { name: 'bluetooth', label: 'Bluetooth', type: 'checkbox' },
  ],
  Geyser: [
    { name: 'capacity_litres', label: 'Capacity (Litres)', type: 'select', options: ['1', '3', '6', '10', '15', '25'] },
    { name: 'heater_type', label: 'Type', type: 'select', options: ['Storage', 'Instant'] },
    { name: 'star_rating', label: 'Star Rating', type: 'select', options: ['1', '2', '3', '4', '5'] },
  ],
  'Air Cooler': [
    { name: 'cooler_type', label: 'Type', type: 'select', options: ['Desert', 'Personal', 'Tower', 'Window'] },
    { name: 'tank_litres', label: 'Tank (Litres)', type: 'number' },
    { name: 'with_remote', label: 'Remote control', type: 'checkbox' },
  ],
  'Small Appliances > Water Purifier': [
    { name: 'purification', label: 'Purification', type: 'multi_select', options: ['RO', 'UV', 'UF', 'Copper', 'Alkaline', 'Mineraliser', 'TDS Controller'] },
    { name: 'storage_litres', label: 'Storage (Litres)', type: 'number' },
  ],
  'Gas Stove': [
    { name: 'burners', label: 'Burners', type: 'select', options: ['1', '2', '3', '4', '5'] },
    { name: 'burner_material', label: 'Burner material', type: 'select', options: ['Brass', 'Aluminium', 'Stainless Steel'] },
    { name: 'glass_top', label: 'Glass top', type: 'checkbox' },
    { name: 'auto_ignition', label: 'Auto ignition', type: 'checkbox' },
  ],
  Earbuds: [
    { name: 'battery_hours', label: 'Playback (hours)', type: 'number' },
    { name: 'anc', label: 'Noise cancellation', type: 'checkbox' },
  ],
  'Washing Machine > Semi Automatic': [
    { name: 'capacity_kg', label: 'Capacity (KG)', type: 'select', options: ['6', '6.5', '7', '7.5', '8', '9', '10', '11', '12'] },
  ],
  Chimney: [
    { name: 'width_cm', label: 'Width (cm)', type: 'select', options: ['60', '75', '90'] },
    { name: 'suction_m3', label: 'Suction (m³/hr)', type: 'number' },
    { name: 'chimney_type', label: 'Mounting', type: 'select', options: ['Wall Mounted', 'Island', 'Built-in'] },
    { name: 'filter_type', label: 'Filter', type: 'select', options: ['Baffle', 'Mesh', 'Filterless'] },
  ],
  Laptop: [
    { name: 'processor', label: 'Processor', type: 'text' },
    { name: 'ram', label: 'RAM (GB)', type: 'select', options: ['4', '8', '16', '32'] },
    { name: 'storage', label: 'Storage (GB)', type: 'select', options: ['256', '512', '1024', '2048'] },
    { name: 'screen_size', label: 'Screen Size (inches)', type: 'number' },
    { name: 'laptop_type', label: 'Type', type: 'select', options: ['Thin & Light', 'Gaming', 'Business'] },
  ],
  'Home Theatre': [
    { name: 'channels', label: 'Channels', type: 'select', options: ['2.1', '4.1', '5.1', '7.1'] },
    { name: 'output_watts', label: 'Output (W)', type: 'number' },
    { name: 'bluetooth', label: 'Bluetooth', type: 'checkbox' },
  ],
  'Refrigerator > Deep Freezer': [
    { name: 'capacity_litres', label: 'Capacity (Litres)', type: 'number' },
    { name: 'freezer_type', label: 'Type', type: 'select', options: ['Chest', 'Upright', 'Visi Cooler'] },
    { name: 'star_rating', label: 'Star Rating', type: 'select', options: ['1', '2', '3', '4', '5'] },
  ],
  Cooktop: [
    { name: 'heating_type', label: 'Heating', type: 'select', options: ['Induction', 'Infrared', 'Hybrid'] },
    { name: 'wattage', label: 'Power (W)', type: 'number' },
    { name: 'burners', label: 'Cooking zones', type: 'select', options: ['1', '2'] },
  ],
  Inverter: [
    { name: 'capacity_va', label: 'Capacity (VA)', type: 'number' },
    { name: 'waveform', label: 'Waveform', type: 'select', options: ['Pure Sine Wave', 'Square Wave'] },
    { name: 'battery_voltage', label: 'Battery voltage (V)', type: 'select', options: ['12', '24'] },
  ],
  'Voltage Stabilizer': [
    { name: 'capacity_kva', label: 'Capacity (kVA)', type: 'number' },
    { name: 'suited_for', label: 'Suited for', type: 'select', options: ['AC', 'Refrigerator', 'TV', 'Washing Machine', 'Whole Home'] },
  ],
  Microphone: [
    { name: 'connection', label: 'Connection', type: 'select', options: ['Wired', 'Wireless'] },
    { name: 'mic_type', label: 'Type', type: 'select', options: ['Handheld', 'Collar', 'Condenser', 'Dynamic'] },
  ],
  'Water Dispenser': [
    { name: 'dispenser_type', label: 'Type', type: 'select', options: ['Table Top', 'Floor Standing'] },
    { name: 'hot_water', label: 'Hot water', type: 'checkbox' },
    { name: 'cooling', label: 'Cooling', type: 'checkbox' },
  ],
  'Water Jug': [
    { name: 'capacity_litres', label: 'Capacity (Litres)', type: 'select', options: ['1', '2', '5', '10', '20'] },
    { name: 'material', label: 'Material', type: 'select', options: ['Plastic', 'Steel', 'Insulated'] },
  ],
  'Refrigerator > Side by Side': [
    { name: 'capacity_litres', label: 'Capacity (Litres)', type: 'number' },
    { name: 'star_rating', label: 'Star Rating', type: 'select', options: ['2', '3', '4', '5'] },
    { name: 'frost_free', label: 'Frost Free', type: 'checkbox' },
  ],
  'Furniture > Dining Table': [
    { name: 'seating_capacity', label: 'Seats', type: 'select', options: ['2', '4', '6', '8'] },
    { name: 'material', label: 'Material', type: 'select', options: ['Wood', 'Glass', 'Metal', 'Engineered Wood'] },
  ],
  'TV > Plasma TV': [
    { name: 'screen_size', label: 'Screen Size (inches)', type: 'number' },
    { name: 'resolution', label: 'Resolution', type: 'select', options: ['HD', 'Full HD'] },
  ],
};

/**
 * Left alone on purpose: these came off invoice lines and are not product
 * types the shop stocks, so they are waiting on a decision to remove them
 * rather than on fields to describe them.
 */
const NOT_PRODUCT_TYPES = ['Scissors', 'Handbag', 'Dinner Set', 'Security Kit', 'Information Technology Software'];

async function main() {
  const prisma = new PrismaClient();
  try {
    const tenant = await prisma.tenant.findFirst({ where: { slug: TENANT_SLUG }, select: { id: true, name: true } });
    if (!tenant) throw new Error(`No tenant with slug "${TENANT_SLUG}".`);

    const cats = await prisma.productCategory.findMany({
      where: { tenantId: tenant.id, isActive: true },
      select: {
        id: true, name: true, parentId: true,
        attributes: { select: { attributeName: true, displayOrder: true } },
      },
    });
    const byId = new Map(cats.map((c) => [c.id, c]));
    const labelOf = (c: (typeof cats)[number]) =>
      c.parentId ? `${byId.get(c.parentId)?.name ?? '?'} > ${c.name}` : c.name;
    const byLabel = new Map(cats.map((c) => [labelOf(c).toLowerCase(), c]));
    const byPlainName = new Map(cats.map((c) => [c.name.toLowerCase(), c]));

    console.log(`${APPLY ? 'Adding fields' : 'Dry run'} — ${tenant.name}\n`);

    let added = 0;
    let already = 0;
    const missing: string[] = [];

    for (const [key, specs] of Object.entries(ATTRIBUTES)) {
      const category = byLabel.get(key.toLowerCase()) ?? byPlainName.get(key.toLowerCase());
      if (!category) {
        missing.push(key);
        continue;
      }
      const have = new Set(category.attributes.map((a) => a.attributeName));
      const wanted = specs.filter((s) => !have.has(s.name));
      if (wanted.length === 0) {
        already += specs.length;
        continue;
      }

      console.log(`${labelOf(category)}`);
      // Start after whatever the category already shows, keeping brand first.
      let order = Math.max(0, ...category.attributes.map((a) => a.displayOrder)) + 1;
      for (const spec of wanted) {
        console.log(`    + ${spec.name} (${spec.label}) :${spec.type}${spec.options ? ` {${spec.options.join(' | ')}}` : ''}`);
        if (APPLY) {
          await prisma.categoryAttribute.create({
            data: {
              tenantId: tenant.id,
              categoryId: category.id,
              attributeName: spec.name,
              attributeLabel: spec.label,
              attributeType: spec.type,
              isRequired: false,
              options: spec.options ?? undefined,
              displayOrder: order,
              isActive: true,
            },
          });
        }
        order += 1;
        added += 1;
      }
      already += specs.length - wanted.length;
    }

    if (missing.length) console.log(`\nnot in this tenant, skipped: ${missing.join(', ')}`);
    console.log(`\nleft alone (not product types): ${NOT_PRODUCT_TYPES.join(', ')}`);
    console.log(
      APPLY
        ? `\nDone — ${added} field${added === 1 ? '' : 's'} added, ${already} already there.`
        : `\n${added} field${added === 1 ? '' : 's'} to add, ${already} already there. Re-run with --apply.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
