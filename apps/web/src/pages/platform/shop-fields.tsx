/** A shop as typed in the console, while onboarding or adding one later. */
export interface ShopForm {
  shopCode: string;
  shopName: string;
  shopGst: string;
  shopPan: string;
  shopAddress1: string;
  shopCity: string;
  shopState: string;
  shopPincode: string;
  shopPhone: string;
}

export const emptyShopForm: ShopForm = {
  shopCode: '',
  shopName: '',
  shopGst: '',
  shopPan: '',
  shopAddress1: '',
  shopCity: '',
  shopState: '',
  shopPincode: '',
  shopPhone: '',
};

export const gstRegex = /^[a-zA-Z0-9]{15}$/;
const pincodeRegex = /^\d{6}$/;
const panRegex = /^[A-Z]{5}\d{4}[A-Z]$/i;

export function validateShop(form: ShopForm): Record<string, string> {
  const e: Record<string, string> = {};
  if (!form.shopCode.trim()) e.shopCode = 'Required';
  if (!form.shopName.trim()) e.shopName = 'Required';
  if (!gstRegex.test(form.shopGst)) e.shopGst = '15 alphanumeric chars';
  if (!panRegex.test(form.shopPan)) e.shopPan = 'Invalid PAN';
  if (!form.shopAddress1.trim()) e.shopAddress1 = 'Required';
  if (!form.shopCity.trim()) e.shopCity = 'Required';
  if (!form.shopState.trim()) e.shopState = 'Required';
  if (!pincodeRegex.test(form.shopPincode)) e.shopPincode = '6 digits';
  if (!form.shopPhone.trim()) e.shopPhone = 'Required';
  return e;
}

export function toShopPayload(form: ShopForm) {
  return {
    code: form.shopCode.trim(),
    name: form.shopName.trim(),
    gstNumber: form.shopGst.trim(),
    panNumber: form.shopPan.trim().toUpperCase(),
    addressLine1: form.shopAddress1.trim(),
    city: form.shopCity.trim(),
    state: form.shopState.trim(),
    pincode: form.shopPincode.trim(),
    phone: form.shopPhone.trim(),
  };
}

const INPUT =
  'w-full rounded-md border bg-field px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/50';

export function ShopFields({
  form,
  update,
  errors,
}: {
  form: ShopForm;
  update: (key: keyof ShopForm, value: string) => void;
  errors: Record<string, string>;
}) {
  const box = (key: keyof ShopForm, label: string, placeholder?: string, upper = false) => (
    <Field label={label} error={errors[key]} required>
      <input
        aria-label={label}
        value={form[key]}
        onChange={(e) => update(key, upper ? e.target.value.toUpperCase() : e.target.value)}
        placeholder={placeholder}
        className={INPUT}
      />
    </Field>
  );
  return (
    <div className="space-y-4 pt-2">
      <div className="grid grid-cols-3 gap-4">
        {box('shopCode', 'Shop code', 'HQ', true)}
        {box('shopName', 'Shop name', 'Acme HQ')}
        {box('shopPhone', 'Phone', '+91…')}
      </div>
      <div className="grid grid-cols-2 gap-4">
        {box('shopGst', 'GSTIN (15 chars)', undefined, true)}
        {box('shopPan', 'PAN (10 chars)', undefined, true)}
      </div>
      {box('shopAddress1', 'Address line 1')}
      <div className="grid grid-cols-3 gap-4">
        {box('shopCity', 'City')}
        {box('shopState', 'State')}
        {box('shopPincode', 'Pincode (6 digits)')}
      </div>
    </div>
  );
}

export function Field({
  label,
  required,
  hint,
  error,
  children,
}: {
  label: string;
  required?: boolean;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="block text-xs font-medium text-muted-foreground mb-1">
        {label} {required && <span className="text-red-500">*</span>}
      </label>
      {children}
      {hint && !error && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}
