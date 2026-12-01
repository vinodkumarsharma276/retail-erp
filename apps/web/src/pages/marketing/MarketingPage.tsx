import { useState, type FormEvent, type ReactNode } from 'react';
import { getApexDomain } from '../../lib/host';

/**
 * Public landing page served on the apex domain (`retailerp.com`).
 *
 * Mix of the two directions the owner picked on the design canvas:
 * B's "register → app" opening and first-day scenes, then A's feature
 * grid, switching steps, pricing and FAQ. Ledger tokens only, so it
 * follows the app's light/dark theme.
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
      <FirstDay />
      <Features />
      <Switching />
      <Pricing />
      <Faq />
      <DemoBand />
      <Footer />
    </div>
  );
}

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
  return (
    <section id="top">
      <Container className="flex flex-col items-center gap-5 pt-14 pb-6 text-center">
        <span className="rounded-full bg-primary-muted px-3 py-1.5 text-[13px] font-semibold text-primary">
          For electronics, furniture and mobile shops that sell on EMI
        </span>
        <h1 className="max-w-[15em] text-4xl sm:text-5xl lg:text-6xl font-bold tracking-tight leading-[1.06]">
          Your installment register, without the crossed-out dates.
        </h1>
        <p className="max-w-[36em] text-lg leading-relaxed text-muted-foreground">
          RetailERP replaces Tally and the paper register for shops that run their own finance.
          Keep the ledger numbers you already use — it remembers every promise, part payment and
          late fee, with GST billing for each of your shops.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <PrimaryLink href={demoHref}>Show me with my register</PrimaryLink>
          <a
            href="#pricing"
            className="inline-flex items-center rounded-lg border border-border-strong bg-card px-5 py-3 font-semibold hover:bg-subtle"
          >
            See pricing
          </a>
        </div>
      </Container>

      <Container className="flex flex-wrap items-stretch gap-6 pt-10 pb-20">
        <RegisterPage />
        <div aria-hidden="true" className="flex w-full justify-center md:w-auto md:items-center">
          <svg
            className="h-10 w-10 rotate-90 text-primary md:rotate-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </div>
        <AppAccount />
      </Container>
    </section>
  );
}

function RegisterPage() {
  const struck = 'line-through text-muted-foreground';
  return (
    <figure className="m-0 flex min-w-0 flex-[1_1_380px] flex-col gap-3">
      <figcaption className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">
        Today · the register
      </figcaption>
      <div
        className="flex-1 whitespace-nowrap rounded-xl border border-border bg-subtle px-4 py-6 font-mono text-[13px] leading-9 sm:px-7 sm:text-[15px]"
        style={{
          backgroundImage:
            'repeating-linear-gradient(to bottom, transparent 0, transparent 35px, hsl(var(--border)) 35px, hsl(var(--border)) 36px)',
        }}
      >
        <div className="flex justify-between gap-4">
          <span>A/c 1182 · Ramesh K · TV</span>
          <span>EMI 2450</span>
        </div>
        <div>3/10 — paid 2450 ✓</div>
        <div className={struck}>3/11 — will pay 8th</div>
        <div className={struck}>8/11 — said 15th</div>
        <div>15/11 — paid 1200 (bal ??)</div>
        <div className="text-destructive">late fee? ask bhaiya</div>
      </div>
    </figure>
  );
}

function AppAccount() {
  const rows: { dot: string; label: string; meta: string }[] = [
    { dot: 'bg-success', label: 'EMI 3 paid in full', meta: '3 Oct · ₹2,450' },
    { dot: 'bg-destructive', label: 'Promise 4.1 broken', meta: '8 Nov' },
    { dot: 'bg-primary', label: 'Part paid, new date set', meta: '15 Nov · ₹1,200' },
    { dot: 'bg-warning', label: 'Late fee added', meta: '₹2/day · ₹44' },
  ];
  return (
    <figure className="m-0 flex min-w-0 flex-[1_1_380px] flex-col gap-3">
      <figcaption className="text-[13px] font-semibold uppercase tracking-wider text-primary">
        With RetailERP
      </figcaption>
      <div className="flex flex-1 flex-col gap-4 rounded-xl border border-border bg-card p-6 shadow-lg">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-[17px] font-semibold">Ramesh Kumar · LED TV</span>
          <span className="font-mono text-sm text-muted-foreground">Ledger VE-1182</span>
        </div>
        <ul className="m-0 list-none p-0 text-sm">
          {rows.map((r) => (
            <li key={r.label} className="flex gap-3.5 border-b border-border py-2.5 last:border-0">
              <span className={`mt-1.5 h-2.5 w-2.5 flex-none rounded-full ${r.dot}`} />
              <span className="flex-1">{r.label}</span>
              <span className="font-mono">{r.meta}</span>
            </li>
          ))}
        </ul>
        <div className="flex justify-between rounded-lg bg-primary-muted px-3.5 py-3 text-[15px]">
          <span className="font-semibold text-primary">Balance due now</span>
          <span className="font-mono font-semibold">₹1,294</span>
        </div>
      </div>
    </figure>
  );
}

function ReplacesStrip() {
  const items = [
    'Tally',
    'Marg',
    'the installment register',
    'bank statement spreadsheets',
    'WhatsApp notes about who promised what',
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

function FirstDay() {
  const scenes = [
    {
      who: 'The customer says',
      line: '“I’ll pay next Tuesday.”',
      body: 'Log the promise in two taps. On Tuesday it is on the collection list; if Tuesday passes it is marked broken and the next promise is numbered, so you know how many times you have heard it.',
    },
    {
      who: 'The customer pays',
      line: 'Half of this month’s EMI.',
      body: 'The payment goes to the oldest dues first and the shortfall is spread over the EMIs still to come. Nobody has to work out the balance at the counter.',
    },
    {
      who: 'You ask',
      line: '“Which shop sold this phone?”',
      body: 'Search the IMEI. See the distributor bill it came in on, every transfer between your shops, and the customer who bought it.',
    },
  ];
  return (
    <section>
      <Container className="py-20">
        <H2>What changes on the first day</H2>
        <div className="mt-10 flex flex-col gap-4">
          {scenes.map((s) => (
            <div
              key={s.who}
              className="flex flex-wrap gap-x-10 gap-y-4 rounded-xl border border-border bg-card px-7 py-6"
            >
              <div className="min-w-0 flex-[1_1_280px]">
                <div className="mb-1.5 text-[13px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {s.who}
                </div>
                <div className="text-xl font-semibold">{s.line}</div>
              </div>
              <p className="m-0 min-w-0 flex-[2_1_380px] text-base leading-relaxed text-muted-foreground">
                {s.body}
              </p>
            </div>
          ))}
        </div>
      </Container>
    </section>
  );
}

function Icon({ d }: { d: string }) {
  return (
    <svg
      aria-hidden="true"
      className="h-7 w-7 text-primary"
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

function Features() {
  const features = [
    {
      icon: 'M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 9h18M8 2v4M16 2v4M8 14h3M8 17h6',
      title: 'Own-finance installments',
      body: 'Interest, file charges and guarantors on every sale. Full payment, part payment or a new promised date — each one kept on the customer’s timeline.',
    },
    {
      icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
      title: 'Late fees and promises',
      body: 'Set your daily late fee once. Shortfalls spread across the remaining EMIs, and a broken promise shows up the morning after.',
    },
    {
      icon: 'M4 21V8l8-5 8 5v13M9 21v-6h6v6',
      title: 'Several shops, separate GST',
      body: 'Each shop bills under its own GSTIN. Switch shops in one click; move stock between them as a proper inter-shop sale.',
    },
    {
      icon: 'M9 2h6a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18h2',
      title: 'Stock down to the IMEI',
      body: 'Follow any phone or appliance from the distributor’s bill, through transfers, to the customer who bought it.',
    },
    {
      icon: 'M3 10h18M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 21h18M12 3l9 5H3z',
      title: 'Bank statements, sorted',
      body: 'Upload a PDF or Excel statement. Entries are categorised for you and anything unclear is set aside for a quick review.',
    },
    {
      icon: 'M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM8 11V7a4 4 0 0 1 8 0v4',
      title: 'Staff see only their part',
      body: 'Decide what the accountant, the counter staff and the collection staff can open. Finance terms stay with you.',
    },
  ];
  return (
    <section id="features" className="border-t border-border bg-card">
      <Container className="py-20">
        <H2>Built around the installment, not bolted on</H2>
        <p className="mt-3 max-w-[40em] text-lg text-muted-foreground">
          Generic accounting software treats EMI as an afterthought. Here it is the centre of the
          book.
        </p>
        <div className="mt-10 grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
          {features.map((f) => (
            <article key={f.title} className="flex flex-col gap-2.5 rounded-xl border border-border bg-background p-6">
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
    ['Bring your Tally purchases', 'Import the Day Book. Items, suppliers and IMEIs come across with it.'],
    [
      'Enter running accounts',
      'Add each open installment with the ledger number from your register, so paper and screen always match.',
    ],
    ['Start billing', 'New sales, GST invoices and collections from day one. We help you set up on a call.'],
  ];
  return (
    <section id="switch">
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
    <section id="pricing" className="border-y border-border bg-card">
      <Container className="py-20">
        <H2>Simple monthly pricing</H2>
        <p className="mt-3 text-lg text-muted-foreground">Priced per shop. No setup fee.</p>
        <div className="mt-10 grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr))]">
          <div className="flex flex-col gap-3.5 rounded-xl border border-border p-7">
            <span className="text-lg font-semibold">Single shop</span>
            <Price value={CONFIG.singleShopPrice} unit="/ month" />
            <ul className="m-0 pl-5 text-[15px] leading-8 text-muted-foreground">
              <li>Sales, installments and GST bills</li>
              <li>Stock with IMEI</li>
              <li>Staff logins with roles</li>
            </ul>
            <a
              href={demoHref}
              className="mt-auto rounded-lg border border-border-strong py-3 text-center font-semibold hover:bg-subtle"
            >
              Book a demo
            </a>
          </div>
          <div className="flex flex-col gap-3.5 rounded-xl border-2 border-primary p-[27px]">
            <span className="text-lg font-semibold">Multi-shop</span>
            <Price value={CONFIG.extraShopPrice} unit="/ extra shop / month" />
            <ul className="m-0 pl-5 text-[15px] leading-8 text-muted-foreground">
              <li>Everything in Single shop</li>
              <li>Inter-shop transfers</li>
              <li>Bank statement analysis</li>
              <li>All shops on one dashboard</li>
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
      'I also sell through finance companies. Does that work?',
      'Yes. Finance-company sales are recorded alongside your own-finance ones, so the day’s sales are all in one list.',
    ],
    [
      'Is there a phone app for collections?',
      'A collection app for field staff is coming. Until then the web app works in any phone browser.',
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
          <h2 className="text-3xl font-bold">Send us one page of your register</h2>
          <p className="mt-2 text-[17px] opacity-90">
            We’ll show you those same accounts in RetailERP on a short call.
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
