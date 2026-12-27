import { useState, type FormEvent, type ReactNode } from 'react';
import { getApexDomain } from '../../lib/host';

/**
 * Public landing page served on the apex domain (`retailerpai.com`).
 *
 * Covers the whole product, module by module — purchases and suppliers,
 * sales and GST billing, installments, bank statements, stock across
 * shops, and the owner's view — rather than only the EMI engine. Ledger
 * tokens only, so it follows the app's light/dark theme.
 *
 * Things still to decide live in CONFIG below — prices and the sales
 * WhatsApp number (from `VITE_SALES_WHATSAPP`, digits with country code).
 */
const CONFIG = {
  whatsapp: ((import.meta.env.VITE_SALES_WHATSAPP as string | undefined) ?? '').replace(/\D/g, ''),
  singleShopPrice: null as string | null, // e.g. '₹1,499'
  extraShopPrice: null as string | null,
};

const demoHref = CONFIG.whatsapp
  ? `https://wa.me/${CONFIG.whatsapp}?text=${encodeURIComponent('Hi, I would like a RetailERP demo for my shop.')}`
  : '#demo';

export function MarketingPage() {
  return (
    <div className="min-h-screen bg-background text-foreground font-sans">
      <Nav />
      <Hero />
      <ReplacesStrip />
      <ItemJourney />
      <AiImport />
      <Modules />
      <AlsoIncluded />
      <Switching />
      <Pricing />
      <Faq />
      <DemoBand />
      <Footer />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Building blocks                                                     */
/* ------------------------------------------------------------------ */

function Container({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`mx-auto max-w-6xl px-4 sm:px-6 ${className}`}>{children}</div>;
}

function H2({ children }: { children: ReactNode }) {
  return (
    <h2 className="text-3xl sm:text-4xl font-bold tracking-tight leading-tight">{children}</h2>
  );
}

function PrimaryLink({ href, children }: { href: string; children: ReactNode }) {
  const external = href.startsWith('http');
  return (
    <a
      href={href}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-3 text-base font-semibold text-primary-foreground hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {children}
    </a>
  );
}

function Logo() {
  return (
    <a href="#top" className="flex items-center gap-2.5 text-foreground no-underline">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary font-mono text-base font-semibold text-primary-foreground">
        R
      </span>
      <span className="text-lg font-bold">RetailERP</span>
    </a>
  );
}

function Icon({ d, className = 'h-6 w-6 text-primary' }: { d: string; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={d} />
    </svg>
  );
}

const ICONS = {
  bill: 'M6 2h9l5 5v15H6zM14 2v6h6M9 13h8M9 17h6',
  box: 'M21 8l-9-5-9 5v8l9 5 9-5zM3 8l9 5 9-5M12 13v8',
  receipt: 'M5 2h14v20l-3-2-2 2-2-2-2 2-2-2-3 2zM9 7h6M9 11h6M9 15h4',
  calendar: 'M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 9h18M8 2v4M16 2v4',
  bank: 'M3 10h18M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 21h18M12 3l9 5H3z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  lock: 'M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM8 11V7a4 4 0 0 1 8 0v4',
  form: 'M4 4h16v16H4zM8 8h8M8 12h8M8 16h4',
  table: 'M3 5h18v14H3zM3 10h18M9 10v9',
  camera: 'M4 7h3l2-3h6l2 3h3v13H4zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  phone: 'M9 2h6a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18h2',
  wallet: 'M3 7h18v13H3zM3 7l3-4h12l3 4M16 13h2',
  shops: 'M3 21V9l5-4 5 4v12M13 21V11l4-3 4 3v10M6 21v-4h4v4',
};

/** A small framed panel used for the illustrative product mocks. */
function Mock({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-lg">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border px-5 py-3.5">
        <span className="font-semibold">{title}</span>
        {meta && <span className="text-sm text-muted-foreground">{meta}</span>}
      </div>
      <div className="px-5 py-4 text-sm">{children}</div>
    </div>
  );
}

function Pill({ tone, children }: { tone: 'info' | 'warning' | 'danger' | 'primary' | 'success'; children: ReactNode }) {
  const cls = {
    info: 'bg-info-muted text-info',
    warning: 'bg-warning-muted text-warning',
    danger: 'bg-destructive-muted text-destructive',
    primary: 'bg-primary-muted text-primary',
    success: 'bg-success-muted text-success',
  }[tone];
  return (
    <span className={`whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-semibold ${cls}`}>
      {children}
    </span>
  );
}

function Row({ left, right, sub }: { left: ReactNode; right: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border py-2.5 last:border-0">
      <div className="min-w-0">
        <div>{left}</div>
        {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
      </div>
      <div className="flex-none text-right font-mono">{right}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page sections                                                       */
/* ------------------------------------------------------------------ */

function Nav() {
  return (
    <header className="border-b border-border bg-card">
      <Container className="flex items-center gap-x-4 py-3 sm:gap-x-7">
        <Logo />
        <span className="flex-1 sm:hidden" />
        <nav className="hidden flex-1 flex-wrap gap-x-6 text-[15px] sm:flex">
          {[
            ['#features', 'Features'],
            ['#ai-import', 'AI import'],
            ['#switch', 'Switching'],
            ['#pricing', 'Pricing'],
            ['#faq', 'FAQ'],
          ].map(([href, label]) => (
            <a key={href} href={href} className="py-2.5 text-muted-foreground hover:text-foreground">
              {label}
            </a>
          ))}
        </nav>
        <a href="#login" className="px-1 py-2.5 text-[15px] font-medium hover:text-primary">
          Log in
        </a>
        <a
          href={demoHref}
          className="whitespace-nowrap rounded-lg bg-primary px-4 py-2.5 text-[15px] font-semibold text-primary-foreground hover:bg-primary-hover"
        >
          Book a demo
        </a>
      </Container>
    </header>
  );
}

function Hero() {
  const modules = [
    ['Purchases', ICONS.bill],
    ['Suppliers', ICONS.wallet],
    ['Stock & IMEI', ICONS.box],
    ['Sales & GST', ICONS.receipt],
    ['Installments', ICONS.calendar],
    ['Bank statements', ICONS.bank],
    ['Expenses', ICONS.form],
    ['Reports', ICONS.chart],
  ];
  return (
    <section id="top">
      <Container className="flex flex-col items-center gap-5 pt-14 pb-16 text-center">
        <span className="rounded-full bg-primary-muted px-3 py-1.5 text-[13px] font-semibold text-primary">
          For electronics, furniture and mobile shops
        </span>
        <h1 className="max-w-[16em] text-4xl sm:text-5xl lg:text-6xl font-bold tracking-tight leading-[1.06]">
          Your whole shop, from the supplier’s bill to the last EMI.
        </h1>
        <p className="max-w-[38em] text-lg leading-relaxed text-muted-foreground">
          RetailERP replaces Tally, Marg and the paper register. Purchases, stock, GST billing,
          supplier dues, installments, expenses and bank statements — for one shop or several, each
          under its own GSTIN.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <PrimaryLink href={demoHref}>Book a demo</PrimaryLink>
          <a
            href="#features"
            className="inline-flex items-center rounded-lg border border-border-strong bg-card px-5 py-3 font-semibold hover:bg-subtle"
          >
            See what it does
          </a>
        </div>
        <ul className="mt-6 grid w-full max-w-4xl list-none grid-cols-2 gap-3 p-0 sm:grid-cols-4">
          {modules.map(([label, d]) => (
            <li
              key={label}
              className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-3.5 py-3 text-left text-[15px] font-medium"
            >
              <Icon d={d} className="h-5 w-5 flex-none text-primary" />
              {label}
            </li>
          ))}
        </ul>
      </Container>
    </section>
  );
}

function ReplacesStrip() {
  const items = [
    'Tally',
    'Marg',
    'the installment register',
    'the supplier khata',
    'bank statement spreadsheets',
  ];
  return (
    <section className="border-y border-border bg-card">
      <Container className="flex flex-wrap items-center gap-x-6 gap-y-2 py-5 text-[15px] text-muted-foreground">
        <span className="font-semibold text-foreground">One place instead of:</span>
        {items.map((item, i) => (
          <span key={item} className="flex items-center gap-6">
            {item}
            {i < items.length - 1 && <span className="text-border-strong" aria-hidden="true">·</span>}
          </span>
        ))}
      </Container>
    </section>
  );
}

/** One handset followed through every module — shows the parts are joined up. */
function ItemJourney() {
  const steps = [
    { icon: ICONS.camera, title: 'Bill scanned', body: 'Photo of the supplier’s invoice fills the purchase, IMEI by IMEI.' },
    { icon: ICONS.box, title: 'Into stock', body: 'The handset is on the shelf of the shop that bought it.' },
    { icon: ICONS.shops, title: 'Moved', body: 'Sent to your other shop as a proper inter-shop sale.' },
    { icon: ICONS.receipt, title: 'Sold', body: 'GST invoice printed; profit worked out after input tax.' },
    { icon: ICONS.calendar, title: 'Paid off', body: 'EMIs collected, promises and late fees tracked.' },
    { icon: ICONS.bank, title: 'In the bank', body: 'The deposit shows on the statement, already categorised.' },
  ];
  return (
    <section>
      <Container className="py-20">
        <H2>Every part of the shop, joined up</H2>
        <p className="mt-3 max-w-[40em] text-lg text-muted-foreground">
          Follow one phone from the distributor to your bank account. Nothing is typed twice.
        </p>
        <ol className="mt-10 grid list-none gap-3 p-0 [grid-template-columns:repeat(auto-fit,minmax(min(100%,160px),1fr))]">
          {steps.map((s, i) => (
            <li key={s.title} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
              <div className="flex items-center justify-between">
                <Icon d={s.icon} />
                <span className="font-mono text-xs font-semibold text-muted-foreground">0{i + 1}</span>
              </div>
              <span className="font-semibold">{s.title}</span>
              <span className="text-sm leading-relaxed text-muted-foreground">{s.body}</span>
            </li>
          ))}
        </ol>
      </Container>
    </section>
  );
}

/**
 * The purchase-sheet item classifier (apps/api/src/modules/purchases/item-classifier.ts):
 * the AI reads the shop's shorthand item names, checks itself against the bill's
 * HSN, and remembers every answer and correction.
 */
function AiImport() {
  const rows: Array<{ raw: string; category: string; detail: string; tag?: ReactNode }> = [
    { raw: 'SAM LED-UA 32H4680FUXXL', category: 'TV › LED TV', detail: 'Samsung · UA32H4680FUXXL · 32"' },
    { raw: 'HIAER REF HRD- 2362BUSA-N/215L', category: 'Refrigerator', detail: 'Haier · HRD-2362BUSA-N · 215 L', tag: <Pill tone="info">Spelling fixed</Pill> },
    { raw: 'VIVO Y28 8+128 GLT GRN', category: 'Mobile › Smartphone', detail: 'Vivo · Y28 · 8 GB / 128 GB · Green' },
    { raw: 'LG W/M- T80KMMB3Z', category: 'Washing Machine › Top Load', detail: 'LG · T80KMMB3Z', tag: <Pill tone="primary">From last month</Pill> },
    { raw: 'USHA Mod:-SM BANDHAN COMPOSITE', category: 'Sewing Machine', detail: 'Usha · Bandhan Composite', tag: <Pill tone="warning">Please check</Pill> },
  ];
  const points = [
    ['Reads your shorthand', 'Category, brand, model, colour, RAM, storage and size, from names like “SAM LED-UA 32…”. Display pieces are marked as demo units.'],
    ['Checks itself against the bill', 'If its answer disagrees with the HSN code your supplier printed, it takes a second look and searches the web for the model.'],
    ['You stay in charge', 'Every answer is shown before anything is saved; doubtful ones are marked for you. A new category is only created if you approve it.'],
    ['Learns your shop', 'Names it has seen before cost nothing next month, and your corrections hold for every later import.'],
  ];
  return (
    <section id="ai-import" className="border-t border-border bg-primary-muted">
      <Container className="flex flex-wrap items-center gap-x-14 gap-y-10 py-20">
        <div className="min-w-0 flex-[1_1_400px]">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-[13px] font-semibold text-primary-foreground">
            <Icon d="M12 3l1.8 4.9L19 9.7l-5.2 1.8L12 16.5l-1.8-5L5 9.7l5.2-1.8zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" className="h-4 w-4" />
            AI purchase import
          </span>
          <div className="mt-4" />
          <H2>Drop in a month of purchases. AI works out what every item is.</H2>
          <p className="mt-3 max-w-[36em] text-lg leading-relaxed text-muted-foreground">
            A Tally purchase register or supplier Excel sheet has no category, brand or model
            column — just your own shorthand. RetailERP reads the sheet exactly, then uses AI on
            the one part no rule can handle: turning those names into proper products.
          </p>
          <dl className="mt-8 grid gap-x-8 gap-y-5 sm:grid-cols-2">
            {points.map(([title, body]) => (
              <div key={title}>
                <dt className="font-semibold">{title}</dt>
                <dd className="m-0 mt-1 text-[15px] leading-relaxed text-muted-foreground">{body}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-7 text-[15px] text-muted-foreground">
            After the import, one click fills in each model’s specifications from the web. A
            suggested MRP waits for you to accept it; prices are never changed on their own.
          </p>
        </div>
        <div className="min-w-0 flex-[1_1_440px]">
          <Mock title="Purchase register · Nov 2026.xlsx" meta="212 items · 5 shown">
            <ul className="m-0 list-none p-0">
              {rows.map((r) => (
                <li key={r.raw} className="border-b border-border py-3 last:border-0">
                  <div className="truncate font-mono text-xs text-muted-foreground">{r.raw}</div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <span aria-hidden="true" className="text-primary">→</span>
                      <span className="font-semibold">{r.category}</span>
                    </span>
                    {r.tag}
                  </div>
                  <div className="pl-5 text-xs text-muted-foreground">{r.detail}</div>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap justify-between gap-2 rounded-lg bg-primary-muted px-3 py-2.5 text-[13px]">
              <span className="font-semibold text-primary">161 remembered · 51 asked the AI</span>
              <span className="text-muted-foreground">1 new category to approve</span>
            </div>
          </Mock>
        </div>
      </Container>
    </section>
  );
}

interface ModuleDef {
  id: string;
  eyebrow: string;
  title: string;
  body: string;
  points: string[];
  mock: ReactNode;
}

function Modules() {
  const modules: ModuleDef[] = [
    {
      id: 'purchases',
      eyebrow: 'Purchases and suppliers',
      title: 'Take a photo of the bill. The purchase fills itself in.',
      body: 'Scan a distributor’s invoice, or bring in a whole Tally purchase register or Excel sheet at once — AI works out what each item is. Every handset keeps its own IMEI.',
      points: [
        'Duplicate bills and repeated IMEIs are caught before they are saved',
        'Purchases made without a bill, recorded on their own series',
        'See what you owe each supplier; pay by cash and cheque at once, settled oldest bill first',
        'Import your Tally creditors list and fold duplicate suppliers into one',
      ],
      mock: (
        <Mock title="Shree Mobiles · Inv SM/2411" meta={<Pill tone="primary">Read from photo</Pill>}>
          <Row left="Redmi 13C 4/128 × 3" sub="IMEI 8691…2214, 8691…2230, 8691…2263" right="₹27,600" />
          <Row left="Samsung A15 6/128 × 2" sub="IMEI 3542…0917, 3542…0925" right="₹31,800" />
          <Row left="GST 18%" right="₹10,692" />
          <div className="mt-3 flex justify-between rounded-lg bg-primary-muted px-3 py-2.5">
            <span className="font-semibold text-primary">Still owed to supplier</span>
            <span className="font-mono font-semibold">₹22,400</span>
          </div>
        </Mock>
      ),
    },
    {
      id: 'sales',
      eyebrow: 'Sales and GST billing',
      title: 'Cash, your own finance or a finance company — one sale screen.',
      body: 'Pick the item by IMEI or name, choose how it is paid, and print a GST invoice with HSN codes. Every sale carries the ledger number from your office register.',
      points: [
        'GST-inclusive prices, discounts and down payments worked out for you',
        'Real profit on each sale, after input tax credit',
        'Low-margin sales flagged; staff sales can wait for the owner’s approval',
        'Finance-company payouts tracked until they arrive',
      ],
      mock: (
        <Mock title="Invoice VE/1251" meta="Ledger VE-1251">
          <Row left="Samsung A15 6/128" sub="IMEI 3542…0917 · HSN 8517" right="₹17,999" />
          <Row left="Taxable value" right="₹15,253" />
          <Row left="CGST 9% + SGST 9%" right="₹2,746" />
          <Row left="Paid as" right={<Pill tone="info">Own finance · 8 EMIs</Pill>} />
          <div className="mt-3 flex justify-between rounded-lg bg-success-muted px-3 py-2.5">
            <span className="font-semibold text-success">Profit after ITC</span>
            <span className="font-mono font-semibold">₹1,368</span>
          </div>
        </Mock>
      ),
    },
    {
      id: 'installments',
      eyebrow: 'Installments',
      title: 'Your EMI register, without the crossed-out dates.',
      body: 'Interest, file charges and guarantors on each own-finance sale. Full payment, part payment or a new promised date — all kept on the customer’s timeline.',
      points: [
        'A daily list of who is due, who is late and whose promise falls today',
        'Part payments go to the oldest dues; the shortfall spreads over later EMIs',
        'Your daily late fee, worked out per sale',
        'Each customer’s payment record turned into a reliability score',
      ],
      mock: (
        <Mock title="Ramesh Kumar · LED TV" meta={<span className="font-mono">Ledger VE-1182</span>}>
          <Row left="EMI 3 paid in full" right="3 Oct · ₹2,450" />
          <Row left={<span className="flex items-center gap-2">Promise 4.1 <Pill tone="danger">broken</Pill></span>} right="8 Nov" />
          <Row left="Part paid, new date set" right="15 Nov · ₹1,200" />
          <Row left="Late fee" right="₹2/day · ₹44" />
          <div className="mt-3 flex justify-between rounded-lg bg-primary-muted px-3 py-2.5">
            <span className="font-semibold text-primary">Balance due now</span>
            <span className="font-mono font-semibold">₹1,294</span>
          </div>
        </Mock>
      ),
    },
    {
      id: 'bank',
      eyebrow: 'Bank statements',
      title: 'Upload any bank’s statement. Get it sorted, not just stored.',
      body: 'PDF, Excel, CSV or a photo — the bank is recognised and every entry is read out and categorised: your own rules first, then built-in ones, then AI for the rest.',
      points: [
        'Each statement checked against its running balance, so no entry goes missing',
        'Unclear, unusual or duplicate entries set aside for a quick review',
        'Teach a rule once — “this UPI ID is rent” — and it applies everywhere',
        'Spending and income by category, exported to Excel',
      ],
      mock: (
        <Mock title="Current account · Nov" meta={<Pill tone="success">Balance check ✓</Pill>}>
          <Row left="UPI / SHREE MOBILES" sub="Supplier payment" right="−₹22,400" />
          <Row left="NEFT / HOME FINANCE LTD" sub="Finance-company payout" right="+₹48,200" />
          <Row left="ELECTRICITY BOARD" sub="Electricity" right="−₹6,180" />
          <Row
            left={<span className="flex flex-wrap items-center gap-2">IMPS / 98XXXX4410 <Pill tone="warning">Review</Pill></span>}
            sub="Large amount to a new payee"
            right="−₹35,000"
          />
        </Mock>
      ),
    },
    {
      id: 'stock',
      eyebrow: 'Stock across your shops',
      title: 'Several shops, each with its own GSTIN — seen together.',
      body: 'Switch shops in one click. Move stock between them as a proper sale from one GST entity to another, and look up any item’s full history.',
      points: [
        'Categories with their own fields — RAM and storage for phones, size for TVs',
        'Stock grouped by model, down to each serial number',
        'Transfers sent, received or cancelled with a full record',
        'Owners see every shop; staff see only theirs',
      ],
      mock: (
        <Mock title="IMEI 8691…2214" meta="Redmi 13C 4/128">
          <Row left="Bought from Shree Mobiles" sub="Main Road shop" right="2 Nov" />
          <Row left="Transferred to Station Road shop" sub="Inter-shop sale, GST invoice" right="9 Nov" />
          <Row left="Sold to Pooja Verma" sub="Own finance · 8 EMIs" right="14 Nov" />
          <Row left="EMI 1 collected" right="14 Dec" />
        </Mock>
      ),
    },
    {
      id: 'owner',
      eyebrow: 'The owner’s view',
      title: 'Know how the month is going before the accountant does.',
      body: 'Sales, collections, overdue accounts and expenses for each shop or all of them, compared with the same month last year.',
      points: [
        'Sales trend and best-selling products',
        'Overdue installments, oldest first',
        'Expenses by category — rent, salary, transport and the rest',
        'This year against last, month by month',
      ],
      mock: (
        <div className="grid grid-cols-2 gap-3">
          {[
            ['Sales this month', '₹14.2L', '+12% vs last year', 'text-success'],
            ['Collected', '₹3.8L', '214 EMIs', 'text-muted-foreground'],
            ['Overdue', '₹1.1L', '37 accounts', 'text-warning'],
            ['Expenses', '₹92,400', 'Rent, salary, power', 'text-muted-foreground'],
          ].map(([label, value, note, tone]) => (
            <div key={label} className="rounded-xl border border-border bg-card p-4 shadow-sm">
              <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</div>
              <div className="mt-1 font-mono text-2xl font-semibold">{value}</div>
              <div className={`mt-0.5 text-xs ${tone}`}>{note}</div>
            </div>
          ))}
        </div>
      ),
    },
  ];

  return (
    <section id="features" className="border-t border-border bg-card">
      <Container className="pt-20 pb-6">
        <H2>Built for shops like yours, module by module</H2>
        <p className="mt-3 max-w-[40em] text-lg text-muted-foreground">
          Generic accounting software stops at the ledger. RetailERP follows the item, the
          customer and the money.
        </p>
      </Container>
      {modules.map((m, i) => (
        <Container
          key={m.id}
          className={`flex flex-wrap items-center gap-x-14 gap-y-8 border-b border-border py-14 last:border-0 ${
            i % 2 ? 'flex-row-reverse' : ''
          }`}
        >
          <div id={m.id} className="min-w-0 flex-[1_1_400px]">
            <div className="mb-2 text-[13px] font-semibold uppercase tracking-wider text-primary">
              {m.eyebrow}
            </div>
            <h3 className="text-2xl sm:text-[28px] font-bold leading-tight">{m.title}</h3>
            <p className="mt-3 text-base leading-relaxed text-muted-foreground">{m.body}</p>
            <ul className="mt-5 flex list-none flex-col gap-2.5 p-0 text-[15px]">
              {m.points.map((p) => (
                <li key={p} className="flex gap-2.5">
                  <Icon d="M5 12l5 5L20 7" className="mt-0.5 h-5 w-5 flex-none text-primary" />
                  {p}
                </li>
              ))}
            </ul>
          </div>
          <div className="min-w-0 flex-[1_1_400px]">{m.mock}</div>
        </Container>
      ))}
    </section>
  );
}

function AlsoIncluded() {
  const items = [
    { icon: ICONS.lock, title: 'Roles down to the field', body: 'Make your own roles. Hide a column, a price or a whole screen from anyone.' },
    { icon: ICONS.form, title: 'Your own fields', body: 'Add fields to products, customers, suppliers and sales without waiting for us.' },
    { icon: ICONS.table, title: 'Tables your way', body: 'Choose and size columns on any list; export or print exactly what you picked.' },
    { icon: ICONS.camera, title: 'Register pages read', body: 'Photograph a page of the sales register and check what was read before saving.' },
    { icon: ICONS.user, title: 'Customer reliability', body: 'See how a customer paid last time before you give them finance again.' },
    { icon: ICONS.phone, title: 'On any phone', body: 'Install it from the browser. Light, dim and dark themes for the long day.' },
  ];
  return (
    <section>
      <Container className="py-20">
        <H2>And the things you notice on day two</H2>
        <div className="mt-10 grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
          {items.map((f) => (
            <article key={f.title} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-6">
              <Icon d={f.icon} />
              <h3 className="m-0 text-lg font-semibold">{f.title}</h3>
              <p className="m-0 text-[15px] leading-relaxed text-muted-foreground">{f.body}</p>
            </article>
          ))}
        </div>
      </Container>
    </section>
  );
}

function Switching() {
  const steps = [
    [
      'Bring your Tally data',
      'Import the creditors list as suppliers and the purchase register as stock — IMEIs and all, with AI sorting every item into its category.',
    ],
    [
      'Enter running accounts',
      'Add each open installment with the ledger number from your register, so paper and screen always match.',
    ],
    [
      'Start billing',
      'New sales, GST invoices, collections and bank statements from day one. We help you set up on a call.',
    ],
  ];
  return (
    <section id="switch" className="border-t border-border bg-card">
      <Container className="py-20">
        <H2>Switching takes a week, not a season</H2>
        <ol className="mt-9 grid list-none gap-5 p-0 [grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr))]">
          {steps.map(([title, body], i) => (
            <li key={title} className="flex flex-col gap-2.5 rounded-xl bg-primary-muted p-6">
              <span className="font-mono text-[15px] font-semibold text-primary">0{i + 1}</span>
              <span className="text-lg font-semibold">{title}</span>
              <span className="text-[15px] leading-relaxed text-muted-foreground">{body}</span>
            </li>
          ))}
        </ol>
      </Container>
    </section>
  );
}

function Price({ value, unit }: { value: string | null; unit: string }) {
  if (!value) return <span className="text-2xl font-semibold">Ask for price</span>;
  return (
    <span className="font-mono text-3xl font-semibold">
      {value}
      <span className="font-sans text-[15px] font-normal text-muted-foreground"> {unit}</span>
    </span>
  );
}

function Pricing() {
  return (
    <section id="pricing" className="border-y border-border">
      <Container className="py-20">
        <H2>Simple monthly pricing</H2>
        <p className="mt-3 text-lg text-muted-foreground">Priced per shop. No setup fee.</p>
        <div className="mt-10 grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr))]">
          <div className="flex flex-col gap-3.5 rounded-xl border border-border bg-card p-7">
            <span className="text-lg font-semibold">Single shop</span>
            <Price value={CONFIG.singleShopPrice} unit="/ month" />
            <ul className="m-0 pl-5 text-[15px] leading-8 text-muted-foreground">
              <li>Purchases, suppliers and stock with IMEI</li>
              <li>Sales and GST invoices</li>
              <li>Installments and collections</li>
              <li>Expenses</li>
              <li>Staff logins with roles</li>
            </ul>
            <a
              href={demoHref}
              className="mt-auto rounded-lg border border-border-strong py-3 text-center font-semibold hover:bg-subtle"
            >
              Book a demo
            </a>
          </div>
          <div className="flex flex-col gap-3.5 rounded-xl border-2 border-primary bg-card p-[27px]">
            <span className="text-lg font-semibold">Multi-shop</span>
            <Price value={CONFIG.extraShopPrice} unit="/ extra shop / month" />
            <ul className="m-0 pl-5 text-[15px] leading-8 text-muted-foreground">
              <li>Everything in Single shop</li>
              <li>Inter-shop transfers</li>
              <li>Bank statement analysis</li>
              <li>Bill scanning and AI purchase import</li>
              <li>All shops on one dashboard, year on year</li>
            </ul>
            <a
              href={demoHref}
              className="mt-auto rounded-lg bg-primary py-3 text-center font-semibold text-primary-foreground hover:bg-primary-hover"
            >
              Book a demo
            </a>
          </div>
        </div>
      </Container>
    </section>
  );
}

function Faq() {
  const items = [
    [
      'Can other businesses see my data?',
      'No. Every business on RetailERP has its own separate space, and you choose which of your own staff see what.',
    ],
    [
      'I keep my books in Tally today. What happens to that data?',
      'Bring your creditors list and purchase register across from Tally exports. Your past purchases, suppliers and IMEIs come with them, and AI turns each item name into a product with its category, brand and model.',
    ],
    [
      'Does the AI change anything without asking?',
      'No. It suggests what each item is and you see every answer before the import is saved. New categories are only made if you approve them, and prices are never filled in on their own.',
    ],
    [
      'Which banks’ statements does it read?',
      'Most Indian banks’ PDF and Excel statements are recognised automatically, and CSV files and photos work too. Anything it is unsure about is set aside for you to check.',
    ],
    [
      'Do I have to use installments?',
      'No. Shops that sell only for cash or through finance companies use the same sales, stock, GST and bank features; installments are there when you need them.',
    ],
    [
      'Is there a phone app for collections?',
      'A collection app for field staff is coming. Until then the web app works in any phone browser and can be installed to the home screen.',
    ],
  ];
  return (
    <section id="faq">
      <Container className="max-w-3xl py-20">
        <H2>Questions shop owners ask</H2>
        <div className="mt-7 border-t border-border">
          {items.map(([q, a]) => (
            <details key={q} className="group border-b border-border py-5">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-[17px] font-semibold">
                {q}
                <span aria-hidden="true" className="text-muted-foreground transition-transform group-open:rotate-45">
                  +
                </span>
              </summary>
              <p className="mb-0 mt-2 text-[15px] leading-relaxed text-muted-foreground">{a}</p>
            </details>
          ))}
        </div>
      </Container>
    </section>
  );
}

function DemoBand() {
  return (
    <section id="demo" className="bg-primary text-primary-foreground">
      <Container className="flex flex-wrap items-center justify-between gap-6 py-16">
        <div className="min-w-0 flex-[1_1_420px]">
          <h2 className="text-3xl font-bold">See it with your own shop’s numbers</h2>
          <p className="mt-2 text-[17px] opacity-90">
            Send a supplier bill, a bank statement and a page of your register. We’ll show you all
            three in RetailERP on a short call.
          </p>
        </div>
        {CONFIG.whatsapp ? (
          <a
            href={demoHref}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-lg bg-card px-6 py-3.5 font-semibold text-primary hover:bg-subtle"
          >
            Message us on WhatsApp
          </a>
        ) : (
          <span className="rounded-lg border border-primary-foreground/40 px-6 py-3.5 font-semibold">
            Contact number coming soon
          </span>
        )}
      </Container>
      <ShopLogin />
    </section>
  );
}

/**
 * Each business logs in on its own subdomain, so "Log in" on the apex
 * asks for the shop address and sends the browser there.
 */
function ShopLogin() {
  const apex = getApexDomain();
  const [slug, setSlug] = useState('');
  const clean = slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');

  function go(e: FormEvent) {
    e.preventDefault();
    if (!clean) return;
    window.location.href = `${window.location.protocol}//${clean}.${apex}${
      window.location.port ? `:${window.location.port}` : ''
    }/login`;
  }

  return (
    <div id="login" className="border-t border-primary-foreground/20">
      <Container className="flex flex-wrap items-center gap-x-6 gap-y-3 py-6">
        <span className="font-semibold">Already a customer?</span>
        <form onSubmit={go} className="flex min-w-0 flex-[1_1_320px] flex-wrap items-center gap-2">
          <label htmlFor="shop-address" className="sr-only">
            Your shop address
          </label>
          <div className="flex min-w-0 flex-1 items-center rounded-lg bg-field text-foreground">
            <input
              id="shop-address"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="yourshop"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-l-lg bg-transparent px-3 py-2.5 outline-none"
            />
            <span className="pr-3 text-muted-foreground">.{apex}</span>
          </div>
          <button
            type="submit"
            disabled={!clean}
            className="rounded-lg border border-primary-foreground/60 px-4 py-2.5 font-semibold hover:bg-primary-foreground/10 disabled:opacity-60"
          >
            Log in
          </button>
        </form>
      </Container>
    </div>
  );
}

function Footer() {
  return (
    <footer>
      <Container className="flex flex-wrap gap-x-6 gap-y-3 py-7 text-sm text-muted-foreground">
        <span>© {new Date().getFullYear()} RetailERP</span>
      </Container>
    </footer>
  );
}
