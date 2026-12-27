import { useState, useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { Loader2, Save, ArrowLeft, AlertCircle, Search, X } from 'lucide-react';
import { useValidationDialog, issuesFromFormErrors } from '../../components/ValidationDialog';
import { cn } from '../../lib/utils';
import { useDebounce } from '../../hooks/useDebounce';
import { CityInput } from '../../components/CityInput';
import { usePermission, useCanCheck } from '../../hooks/usePermission';
import {
  useCustomerDetailQuery,
  useCustomerSearchQuery,
  useCreateCustomerMutation,
  useUpdateCustomerMutation,
} from '../../hooks/useCustomers';
import type { Customer } from '@retailerp/shared-types';
import { isValidAadhaar, isValidPhone, isValidPincode } from '@retailerp/shared-utils';
import { phoneText } from './phoneText';

// ---------------------------------------------------------------------------
// Form values
// ---------------------------------------------------------------------------
interface CustomerFormValues {
  name: string;
  phone: string;
  altPhone: string;
  aadhaarNumber: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  pincode: string;
  zone: string;
  isGuarantor: boolean;
  customerType: 'individual' | 'business';
  businessName: string;
  gstNumber: string;
}

const defaultValues: CustomerFormValues = {
  name: '',
  phone: '',
  altPhone: '',
  aadhaarNumber: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  state: '',
  pincode: '',
  zone: '',
  isGuarantor: false,
  customerType: 'individual',
  businessName: '',
  gstNumber: '',
};

function toFormValues(c: Customer): CustomerFormValues {
  return {
    name: c.name,
    phone: c.phone ?? '',
    altPhone: c.altPhone ?? '',
    aadhaarNumber: c.aadhaarNumber ?? '',
    addressLine1: c.addressLine1 ?? '',
    addressLine2: c.addressLine2 ?? '',
    city: c.city ?? '',
    state: c.state ?? '',
    pincode: c.pincode ?? '',
    zone: c.zone ?? '',
    isGuarantor: c.isGuarantor ?? false,
    customerType: c.customerType ?? 'individual',
    businessName: c.businessName ?? '',
    gstNumber: c.gstNumber ?? '',
  };
}

const HIDDEN_HINT = 'Hidden - type to replace';

// Per-shop zones — today identical across shops; the field is also
// surfaced via the DB-driven form_definitions so this list could be
// pulled from there in the future.
const ZONE_OPTIONS = ['East', 'West', 'North', 'South', 'Delhi', 'Ghaziabad', 'Noida'] as const;

// ---------------------------------------------------------------------------
// INDIAN STATES list for dropdown
// ---------------------------------------------------------------------------
const INDIAN_STATES = [
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chhattisgarh',
  'Delhi',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
];

export function CustomerFormPage() {
  const navigate = useNavigate();
  const { id } = useParams<{ id: string }>();
  const isEditMode = !!id;

  // Zone field is gated by the `view.customer.address.zone` permission.
  // Owner & Admin always have it; Owner can grant to any other role.
  const canSeeZone = usePermission('view.customer.address.zone');
  const canSeeGuarantors = useCanCheck()('customers.view_guarantor_chain');

  // Guarantor search
  const [guarantorSearchText, setGuarantorSearchText] = useState('');
  const debouncedGuarantorSearch = useDebounce(guarantorSearchText, 300);
  const guarantorSearchQuery = useCustomerSearchQuery(debouncedGuarantorSearch);
  const guarantorResults = (guarantorSearchQuery.data ?? []).filter((c) => c.id !== id);
  const [selectedGuarantor, setSelectedGuarantor] = useState<Customer | null>(null);
  const [changingGuarantor, setChangingGuarantor] = useState(false);
  const [showGuarantorDropdown, setShowGuarantorDropdown] = useState(false);

  // Load existing customer in edit mode
  const { data: existingCustomer, isLoading: isLoadingCustomer } =
    useCustomerDetailQuery(id);

  // Mutations
  const createMutation = useCreateCustomerMutation();
  const updateMutation = useUpdateCustomerMutation();
  const isSaving = createMutation.isPending || updateMutation.isPending;

  // Form
  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors },
  } = useForm<CustomerFormValues>({ defaultValues });

  // A refused field is said in front of the person, not only beside the
  // field — which on a long form is a screen away from the button.
  const validation = useValidationDialog();
  const showFieldErrors = (formErrors: Record<string, unknown>) =>
    validation.show(issuesFromFormErrors(formErrors));

  const isGuarantor = watch('isGuarantor');
  const customerType = watch('customerType');

  // Pre-fill form when editing
  useEffect(() => {
    if (existingCustomer && isEditMode) {
      reset(toFormValues(existingCustomer));
      // Set guarantor if present
      if ((existingCustomer as any).guarantor) {
        setSelectedGuarantor((existingCustomer as any).guarantor);
      }
    }
  }, [existingCustomer, isEditMode, reset]);

  // What the form started from. Saving sends only what differs, so a value the
  // person can't see (Aadhaar, phone) or never touched is not overwritten.
  const original = isEditMode && existingCustomer ? toFormValues(existingCustomer) : null;
  const isUnchanged = (field: keyof CustomerFormValues, value: string) =>
    !!original && value.trim() === String(original[field]).trim();
  const phoneHidden = !!existingCustomer && isEditMode && existingCustomer.phone === undefined;
  const aadhaarHidden = !!existingCustomer && isEditMode && existingCustomer.aadhaarNumber === undefined;

  const saveChanges = (formData: CustomerFormValues, customer: Customer) => {
    const before = toFormValues(customer);
    const payload: Record<string, unknown> = {};
    const wanted = {
      ...formData,
      businessName: formData.customerType === 'business' ? formData.businessName : '',
      gstNumber: formData.customerType === 'business' ? formData.gstNumber.toUpperCase() : '',
    };
    for (const key of Object.keys(before) as Array<keyof CustomerFormValues>) {
      const value = wanted[key];
      if (typeof value === 'boolean') {
        if (value !== before[key]) payload[key] = value;
      } else if (value.trim() !== String(before[key]).trim()) {
        payload[key] = value.trim() || null;
      }
    }
    if (!canSeeZone) delete payload.zone;
    if (canSeeGuarantors) {
      const guarantorId = selectedGuarantor?.id ?? null;
      if (guarantorId !== (customer.guarantorId ?? null)) payload.guarantorId = guarantorId;
    } else {
      delete payload.isGuarantor;
    }

    const done = () => navigate(`/customers/${customer.id}`, { replace: true });
    if (Object.keys(payload).length === 0) return done();
    updateMutation.mutate({ id: customer.id, payload }, { onSuccess: done, onError: showApiIssues });
  };

  const showApiIssues = (error: unknown) => {
    const details = (error as any)?.response?.data?.details;
    if (!Array.isArray(details)) return;
    validation.show(details.map((d: { field: string; message: string }) => ({ severity: 'block' as const, title: d.message, field: d.field })));
  };

  const onSubmit = (formData: CustomerFormValues) => {
    if (isEditMode) {
      if (existingCustomer) saveChanges(formData, existingCustomer);
      return;
    }

    const payload: Record<string, unknown> = {
      name: formData.name.trim(),
      phone: formData.phone.trim(),
      altPhone: formData.altPhone.trim() || undefined,
      aadhaarNumber: formData.aadhaarNumber.trim() || undefined,
      addressLine1: formData.addressLine1.trim() || undefined,
      addressLine2: formData.addressLine2.trim() || undefined,
      city: formData.city.trim() || undefined,
      state: formData.state || undefined,
      pincode: formData.pincode.trim() || undefined,
      isGuarantor: formData.isGuarantor,
      guarantorId: selectedGuarantor?.id,
      customerType: formData.customerType,
      businessName:
        formData.customerType === 'business' && formData.businessName.trim()
          ? formData.businessName.trim()
          : null,
      gstNumber:
        formData.customerType === 'business' && formData.gstNumber.trim()
          ? formData.gstNumber.trim().toUpperCase()
          : null,
    };

    // Only send zone when the user has permission to edit it.
    if (canSeeZone) {
      payload.zone = formData.zone || null;
    }

    createMutation.mutate(payload, {
      onSuccess: (data) => {
        navigate(`/customers/${data.id}`, { replace: true });
      },
      onError: showApiIssues,
    });
  };

  // Error message from mutation
  const mutationError = createMutation.error || updateMutation.error;
  const errorMessage = mutationError
    ? (mutationError as any)?.response?.data?.error ??
      (mutationError as any)?.response?.data?.message ??
      'Something went wrong. Please try again.'
    : null;

  // Loading state for edit mode
  if (isEditMode && isLoadingCustomer) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (isEditMode && existingCustomer && !existingCustomer.canEdit) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <AlertCircle className="mb-4 h-12 w-12 text-destructive" />
        <h2 className="mb-2 text-lg font-medium">You can't edit this customer</h2>
        <p className="mb-4 text-sm text-muted-foreground">
          {existingCustomer.shop
            ? `They belong to ${existingCustomer.shop.name}, and you don't have access to that shop.`
            : "You don't have access to this customer's shop."}
        </p>
        <button onClick={() => navigate(-1)} className="text-sm text-primary hover:underline">
          Go back
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-6xl">
      {/* Page header */}
      <div className="flex items-center gap-4 mb-6">
        <button
          onClick={() => navigate(-1)}
          className="rounded-md p-2 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <h1 className="text-display">
          {isEditMode ? 'Edit Customer' : 'Add Customer'}
        </h1>
      </div>

      <form onSubmit={handleSubmit(onSubmit, showFieldErrors)} className="space-y-8">
      {validation.dialog}
        {/* Section 1: Basic Info */}
        <section className="rounded-lg border bg-card p-6">
          <h2 className="text-lg font-medium mb-4">Basic Information</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {/* Name */}
            <div className="sm:col-span-2 lg:col-span-1">
              <label htmlFor="name" className="block text-sm font-medium mb-1.5">
                Name <span className="text-destructive">*</span>
              </label>
              <input
                id="name"
                type="text"
                {...register('name', { required: 'Name is required' })}
                placeholder="e.g. Rajesh Kumar"
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                  errors.name && 'border-destructive',
                )}
              />
              {errors.name && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.name.message}
                </p>
              )}
            </div>

            {/* Phone */}
            <div>
              <label htmlFor="phone" className="block text-sm font-medium mb-1.5">
                Phone <span className="text-destructive">*</span>
              </label>
              <input
                id="phone"
                type="tel"
                {...register('phone', {
                  validate: (v) =>
                    isUnchanged('phone', v) ||
                    (!v.trim() ? 'Phone number is required' : isValidPhone(v) || 'Enter a valid 10-digit Indian mobile number'),
                })}
                placeholder={phoneHidden ? HIDDEN_HINT : 'e.g. 9876543210'}
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                  errors.phone && 'border-destructive',
                )}
              />
              {errors.phone && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.phone.message}
                </p>
              )}
            </div>

            {/* Alt Phone */}
            <div>
              <label htmlFor="altPhone" className="block text-sm font-medium mb-1.5">
                Alt. Phone
              </label>
              <input
                id="altPhone"
                type="tel"
                {...register('altPhone')}
                placeholder={phoneHidden ? HIDDEN_HINT : 'Optional alternate number'}
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                )}
              />
            </div>

            {/* Aadhaar Number */}
            <div>
              <label htmlFor="aadhaarNumber" className="block text-sm font-medium mb-1.5">
                Aadhaar Number
              </label>
              <input
                id="aadhaarNumber"
                type="text"
                {...register('aadhaarNumber', {
                  validate: (v) =>
                    !v.trim() || isUnchanged('aadhaarNumber', v) || isValidAadhaar(v) || 'Enter a valid 12-digit Aadhaar number',
                })}
                placeholder={aadhaarHidden ? HIDDEN_HINT : 'e.g. 123456789012'}
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                  errors.aadhaarNumber && 'border-destructive',
                )}
              />
              {errors.aadhaarNumber && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.aadhaarNumber.message}
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Section 2: Address */}
        <section className="rounded-lg border bg-card p-6">
          <h2 className="text-lg font-medium mb-4">Address</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {/* Address Line 1 */}
            <div className="sm:col-span-2 lg:col-span-3">
              <label htmlFor="addressLine1" className="block text-sm font-medium mb-1.5">
                Address Line 1
              </label>
              <input
                id="addressLine1"
                type="text"
                {...register('addressLine1')}
                placeholder="Street address, building, floor"
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                )}
              />
            </div>

            {/* Address Line 2 */}
            <div className="sm:col-span-2 lg:col-span-3">
              <label htmlFor="addressLine2" className="block text-sm font-medium mb-1.5">
                Address Line 2
              </label>
              <input
                id="addressLine2"
                type="text"
                {...register('addressLine2')}
                placeholder="Area, landmark (optional)"
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                )}
              />
            </div>

            {/* City */}
            <div>
              <label htmlFor="city" className="block text-sm font-medium mb-1.5">
                City
              </label>
              <CityInput
                id="city"
                {...register('city')}
                placeholder="e.g. Delhi"
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                )}
              />
            </div>

            {/* State */}
            <div>
              <label htmlFor="state" className="block text-sm font-medium mb-1.5">
                State
              </label>
              <select
                id="state"
                {...register('state')}
                className={cn(
                  'w-full appearance-none rounded-md border bg-field px-3 py-2.5 text-sm',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                )}
              >
                <option value="">Select State...</option>
                {INDIAN_STATES.map((state) => (
                  <option key={state} value={state}>
                    {state}
                  </option>
                ))}
              </select>
            </div>

            {/* Pincode */}
            <div>
              <label htmlFor="pincode" className="block text-sm font-medium mb-1.5">
                Pincode
              </label>
              <input
                id="pincode"
                type="text"
                {...register('pincode', {
                  validate: (v) =>
                    !v.trim() || isUnchanged('pincode', v) || isValidPincode(v.trim()) || 'Enter a valid 6-digit pincode',
                })}
                placeholder="e.g. 110001"
                className={cn(
                  'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                  'placeholder:text-muted-foreground',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                  errors.pincode && 'border-destructive',
                )}
              />
              {errors.pincode && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.pincode.message}
                </p>
              )}
            </div>

            {/* Zone — gated by `view.customer.address.zone` permission.
                Owner & Admin always have it; others see only when granted. */}
            {canSeeZone && (
              <div>
                <label htmlFor="zone" className="block text-sm font-medium mb-1.5">
                  Zone
                </label>
                <select
                  id="zone"
                  {...register('zone')}
                  className={cn(
                    'w-full appearance-none rounded-md border bg-field px-3 py-2.5 text-sm',
                    'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                  )}
                >
                  <option value="">Select Zone...</option>
                  {ZONE_OPTIONS.map((z) => (
                    <option key={z} value={z}>{z}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </section>

        {/* Section 3: Business / B2B */}
        <section className="rounded-lg border bg-card p-6">
          <h2 className="text-lg font-medium mb-4">Customer Type</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            <div>
              <label htmlFor="customerType" className="block text-sm font-medium mb-1.5">
                Type
              </label>
              <select
                id="customerType"
                {...register('customerType')}
                className={cn(
                  'w-full appearance-none rounded-md border bg-field px-3 py-2.5 text-sm',
                  'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                )}
              >
                <option value="individual">Individual</option>
                <option value="business">Business (B2B)</option>
              </select>
            </div>

            {customerType === 'business' && (
              <>
                <div className="sm:col-span-2 lg:col-span-2">
                  <label htmlFor="businessName" className="block text-sm font-medium mb-1.5">
                    Business Name <span className="text-destructive">*</span>
                  </label>
                  <input
                    id="businessName"
                    type="text"
                    {...register('businessName', {
                      validate: (v) =>
                        customerType !== 'business' || !!v.trim() || (original?.customerType === 'business' && isUnchanged('businessName', v)) || 'Business name is required for B2B',
                    })}
                    placeholder="e.g. Acme Distributors Pvt Ltd"
                    className={cn(
                      'w-full rounded-md border bg-field px-3 py-2.5 text-sm',
                      'placeholder:text-muted-foreground',
                      'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                      errors.businessName && 'border-destructive',
                    )}
                  />
                  {errors.businessName && (
                    <p className="mt-1 text-xs text-destructive">
                      {errors.businessName.message}
                    </p>
                  )}
                </div>
                <div>
                  <label htmlFor="gstNumber" className="block text-sm font-medium mb-1.5">
                    GSTIN <span className="text-destructive">*</span>
                  </label>
                  <input
                    id="gstNumber"
                    type="text"
                    maxLength={15}
                    {...register('gstNumber', {
                      validate: (v) => {
                        if (customerType !== 'business' || (original?.customerType === 'business' && isUnchanged('gstNumber', v))) return true;
                        if (!v.trim()) return 'GSTIN is required for B2B';
                        return /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(v.trim().toUpperCase()) || 'Enter a valid 15-character GSTIN';
                      },
                    })}
                    placeholder="e.g. 07AAAAA0000A1Z5"
                    className={cn(
                      'w-full rounded-md border bg-field px-3 py-2.5 text-sm uppercase',
                      'placeholder:text-muted-foreground',
                      'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                      errors.gstNumber && 'border-destructive',
                    )}
                  />
                  {errors.gstNumber && (
                    <p className="mt-1 text-xs text-destructive">
                      {errors.gstNumber.message}
                    </p>
                  )}
                </div>
              </>
            )}
          </div>
        </section>

        {/* Section 4: Guarantor. Someone who can't see guarantors can't change an existing one. */}
        {(!isEditMode || canSeeGuarantors) && (
        <section className="rounded-lg border bg-card p-6">
          <h2 className="text-lg font-medium mb-4">Guarantor Link</h2>

          {/* Is Guarantor toggle */}
          <label className="flex items-center gap-3 mb-4 cursor-pointer">
            <input
              type="checkbox"
              {...register('isGuarantor')}
              className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <span className="text-sm font-medium">
              This is a guarantor record (this person guarantees for others)
            </span>
          </label>

          {/* A guarantor can have one too, but isn't offered the search. */}
          {(!isGuarantor || selectedGuarantor) && (
            <div>
              <label className="block text-sm font-medium mb-1.5">
                Select Guarantor (optional)
              </label>

              {selectedGuarantor && !changingGuarantor ? (
                <div className="flex items-center justify-between rounded-md border p-3 bg-green-50 dark:bg-green-950/30 border-green-200 dark:border-green-800">
                  <div>
                    <p className="text-sm font-medium text-green-800 dark:text-green-200">
                      {selectedGuarantor.name}
                    </p>
                    <p className="text-xs text-green-600 dark:text-green-400">
                      {phoneText(selectedGuarantor.phone)}
                      {selectedGuarantor.customerCode &&
                        ` | ${selectedGuarantor.customerCode}`}
                    </p>
                  </div>
                  <div className="flex gap-4">
                    <button
                      type="button"
                      onClick={() => {
                        setChangingGuarantor(true);
                        setGuarantorSearchText('');
                      }}
                      className="text-sm text-primary hover:underline"
                    >
                      Change
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedGuarantor(null)}
                      className="text-sm text-destructive hover:underline"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ) : (
                <div className="relative max-w-md">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <input
                    type="text"
                    value={guarantorSearchText}
                    onChange={(e) => {
                      setGuarantorSearchText(e.target.value);
                      setShowGuarantorDropdown(true);
                    }}
                    onFocus={() => setShowGuarantorDropdown(true)}
                    placeholder="Search guarantor by name or phone (min 2 chars)..."
                    className={cn(
                      'w-full rounded-md border bg-field pl-9 pr-8 py-2.5 text-sm',
                      'placeholder:text-muted-foreground',
                      'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
                    )}
                  />
                  {guarantorSearchText && (
                    <button
                      type="button"
                      onClick={() => {
                        setGuarantorSearchText('');
                        setShowGuarantorDropdown(false);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}

                  {/* Dropdown results */}
                  {showGuarantorDropdown && debouncedGuarantorSearch.length >= 2 && (
                    <div className="absolute z-20 mt-1 w-full rounded-md border bg-card shadow-lg max-h-48 overflow-y-auto">
                      {guarantorSearchQuery.isLoading ? (
                        <div className="flex items-center gap-2 p-3 text-sm text-muted-foreground">
                          <Loader2 className="h-4 w-4 animate-spin" />
                          Searching...
                        </div>
                      ) : guarantorResults.length === 0 ? (
                        <p className="p-3 text-sm text-muted-foreground">
                          No customers found.
                        </p>
                      ) : (
                        guarantorResults.map((cust) => (
                          <button
                            key={cust.id}
                            type="button"
                            onClick={() => {
                              setSelectedGuarantor(cust);
                              setChangingGuarantor(false);
                              setGuarantorSearchText('');
                              setShowGuarantorDropdown(false);
                            }}
                            className="w-full text-left px-3 py-2 hover:bg-muted transition-colors border-b last:border-0"
                          >
                            <p className="text-sm font-medium">{cust.name}</p>
                            <p className="text-xs text-muted-foreground">
                              {phoneText(cust.phone)}
                              {cust.customerCode && ` | ${cust.customerCode}`}
                            </p>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                  {selectedGuarantor && (
                    <button
                      type="button"
                      onClick={() => setChangingGuarantor(false)}
                      className="mt-1 text-xs text-primary hover:underline"
                    >
                      Keep {selectedGuarantor.name}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
        )}

        {/* Error */}
        {errorMessage && (
          <div className="flex items-center gap-2 rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {errorMessage}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center gap-4 pt-2">
          <button
            type="submit"
            disabled={isSaving}
            className={cn(
              'flex items-center gap-2 rounded-md bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground',
              'hover:bg-primary/90 transition-colors',
              'disabled:opacity-50 disabled:cursor-not-allowed',
            )}
          >
            {isSaving ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                <Save className="h-4 w-4" />
                {isEditMode ? 'Update Customer' : 'Save Customer'}
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="rounded-md border px-6 py-2.5 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
