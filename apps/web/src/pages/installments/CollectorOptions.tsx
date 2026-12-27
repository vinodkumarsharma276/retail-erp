import type { AssignmentSummary } from '@retailerp/shared-types';

type Collectors = AssignmentSummary['collectors'];

/** Collectors first: people who see every account can collect without being given any. */
export function CollectorOptions({ collectors, counts = false }: { collectors: Collectors; counts?: boolean }) {
  const option = (c: Collectors[number]) => (
    <option key={c.id} value={c.id}>
      {c.name}
      {counts ? ` (${c.accounts})` : ''}
    </option>
  );
  const limited = collectors.filter((c) => !c.seesAllAccounts);
  const others = collectors.filter((c) => c.seesAllAccounts);
  return (
    <>
      {limited.length > 0 && <optgroup label="Collectors">{limited.map(option)}</optgroup>}
      {others.length > 0 && <optgroup label="Others who can take payments">{others.map(option)}</optgroup>}
    </>
  );
}
