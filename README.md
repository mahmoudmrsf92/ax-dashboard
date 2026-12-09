# مبيعات ومشتريات ومخزون AX

داشبورد مستقل على GitHub Pages يعرض بيانات AX مباشرة من Microsoft Dynamics 365 Finance & Operations (OData)، من غير إكسيل ومن غير Google Drive.

- التبويبات: الرئيسية، المبيعات والربحية، المشتريات، المخزون، مقارنة بالشهور، كشوف الموردين، مبيعات السنين، العملاء.
- العملاء: كل العملاء من AX (CustomersV3) — رقم العميل، الاسم، المجموعة، شروط الدفع، العملة، الحالة، العنوان/التليفون — مع بحث بالاسم/الرقم، وترتيب بالاسم أو برقم العميل، وعدد العملاء، وتصدير إكسيل. من غير فلتر تاريخ (بيانات أساسية).
- كشوف الموردين: كشف لكل مورد — إجمالي الفواتير (صافي بعد المرتجعات والخصومات)، إجمالي المدفوعات (صافي بعد الشيكات المرتجعة)، الرصيد الحالي، الحالة (دائن/مدين/متوازن) — مع بحث بالمورد، وفواتير مقابل مدفوعات آخر 6 أشهر، وتوزيع الموردين حسب الحالة.
- مبيعات السنين: نفس داشبورد «مبيعات وربحية السنين» — كروت السنين، مبيعات الموردين بالسنين، مقارنة المورد بالشهور، التقسيم السلعي حسب عائلة الصنف أو الخامة.

## العملاء — التشغيلة دي عملاء بس (وقف الباقي)

بأمر محمود «وقف الباقي»: المحدّث في التشغيلة دي بيجيب **داتا العملاء بس** (`CUSTOMERS_ONLY = true` في أول `scripts/update-from-ax.mjs`). المبيعات والمشتريات والمخزون وVendTrans وكشوف الموردين **متوقفة مؤقتاً مش ملغية** — الكود بتاعها موجود زي ما هو وبيتخطى بس في التشغيلة دي، وباقي التبويبات بتفضل في الصفحة من غير داتا جديدة لحد ما نرجّعها (نغيّر `CUSTOMERS_ONLY` لـ `false` ونشغّل تاني). الـ payload فيه `customersOnly: true` و`pausedEntities: ["sales", "purchases", "inventory", "suppliers", "salesYears", "monthly"]` عشان الصفحة توضّح ده.

**حقول العملاء (متأكدة من Microsoft Learn — Customers V3 entity، المجموعة `CustomersV3`):** `CustomerAccount` (المفتاح)، `OrganizationName` (اسم المنظمة — في Customer definitions اسمه `NAME`)، `CustomerGroupId`، `SaleCurrencyCode` (مكتوبة Sale- مش Sales-)، `PaymentTerms`، `PaymentMethod`، `PartyType`، `PersonFirstName`/`PersonLastName`، `AddressCity`، `AddressCountryRegionId`، `AddressDescription`. من غير `DataAreaId` في الـ `$select` (بتعمل 400 — حقل نظام مش قابل للاختيار). **مفيش حقل Status/Blocked ولا تليفون صريح على CustomersV3** — الحالة بتعرض `PartyType` (Organization/Person)، والعنوان/التليفون بيعرض `AddressDescription` أو المدينة/المحافظة/الدولة. المحدّث بيجرّب المجموعات بالترتيب `CustomersV3` ثم `Customers` ثم `CustomersV2`، و`$select` الكامل ثم `CustomerAccount,OrganizationName` ثم من غير `$select` — ولو العملاء فشلوا خالص التشغيلة بتفشل بصوت عالي بدل ما تنشر سناب فاضية.

## ما قبل 2026 وما بعده (HIST + AX)

- **قبل 2026: HIST.** بيانات المبيعات قبل 2026 محفوظة كما هي في صندوق `HIST_BOX` المشفر المدمج في `index.html`، منسوخ حرفيًا من داشبورد «مبيعات وربحية السنين» (نفس الباسوورد والملح وPBKDF2 310000)، فبيتفك تشفيره بنفس الباسوورد. المحدّث لا يمسّها أبدًا: أي صف من AX بتاريخ قبل 2026 بيتسجّل ويتستبعد من `salesYearsRows` و`supplierRows`.
- **من 2026 وطالع: AX لايف.** المحدّث بيجيبها من OData وينشرها في `snap.json` (`salesYearsRows` و`supplierRows` و`supplierMonthlyRows`).
- **الدمج في المتصفح:** تبويب «مبيعات السنين» بيدمج HIST (قبل 2026) + AX (من 2026) من غير تكرار — المفتاح (السنة، الشهر، المورد، العائلة، الخامة)، وHIST هي مصدر الحقيقة قبل 2026 وAX من 2026. وتبويب «كشوف الموردين» بيدمج `supplierHistRows` (قبل 2026، من الـ Drive fallback الاختياري) + `supplierRows` (AX من 2026) لكل مورد.
- **المدفوعات في كشوف الموردين:** من AX نفسه — كشف الحساب كله من VendTrans (راجع قسم «المدفوعات من AX» تحت).
- الرئيسية: إجمالي المبيعات، إجمالي الربح، نسبة الربح %، إجمالي المشتريات، قيمة المخزون، عدد الموردين / الأصناف، مع «آخر تحديث للملف» (تاريخ بيانات AX) و«آخر تحديث فعلي» (آخر تشغيل للمحدّث).
- المبيعات والربحية: جدول بالمورد والسنة — مبيعات وربح ونسبة ربح، بنفس شكل داشبورد «مبيعات وربحية السنين». الربح = المبيعات − التكلفة، والتكلفة من آخر سعر شراء للصنف في AX؛ لو مفيش تكلفة معروفة للسطر، الربح يظهر «—».
- المشتريات: جدول بالمورد والسنة/الشهر — مبلغ المشتريات والكمية، من PurchaseOrderLines.
- المخزون: جدول بالصنف والعائلة والخامة والمخزن — الكمية المتاحة وتكلفة الوحدة وقيمة المخزون، من InventoryOnHandAggregatedByWarehouse.
- مقارنة بالشهور: مبيعات ومشتريات وربح لكل شهر في أحدث سنة.

## كشف الحساب كله من VendTrans — والمدفوعات من AX

المدفوعات موجودة في AX أكيد: هي في جدول `VendTrans` — صف لكل مبلغ مرحّل في حسابات الدائنين (فاتورة، دفعة، إشعار دائن)، بحقول `AccountNum` و`TransDate` و`TransType` و`AmountCur` و`AmountMST` و`Invoice` و`Voucher` و`DueDate` و`SettleAmountMST` و`Closed`. الفواتير والمدفوعات بإشارات متعاكسة في `AmountMST`، فالأرصدة هي مجاميع مباشرة.

مفيش كيان OData قياسي اسمه `VendTrans` / `VendTransOpen` بالظبط، لكن الكيانات دي بتكشف بيانات VendTrans، والمحدّث بيجرّبها بالترتيب ده وبيستخدم أول واحد يرجّع صفوف قابلة للاستخدام (وبيسجّل في اللوج أي كيان اشتغل وعدد الصفوف):

1. `VendTransBiEntity` (المجموعة `VendTransBiEntities` — كيان قراءة فقط للـ BI)
2. `CustVendTrans` (حركات العملاء والموردين)
3. `VendTransCDREntity`
4. `VendorPaymentJournalLineSettledInvoiceEntity` ثم `VendPaymentBIVendTransOpen`
5. `VendorInvoiceTransactions` ثم `VendInvoiceJour` (للفواتير، للمطابقة)

لو الكيان الأول رجّع صفوف ناقصة الحقول، المحدّث بيجرّب اللي بعده وبيكمل منه، وبياخد الأكمل.

**التصنيف:** `TransType` هو تعداد `LedgerTransType` (رقم في OData، وأحيانًا نص): `15 Payment` و`24 Settlement` و`19 BillOfExchange` = دفعة، `14 Vend` و`3 Purch` = فاتورة، `27 CashDiscount` و`35 WriteOff` = خصم/مرتجع (بينقّص المستحق). النصوص اللي فيها payment/Paym/VCHECK/check/settle = دفعة، واللي فيها credit/return = مرتجع. صف الفاتورة فيه رقم فاتورة، وصف الدفعة فاضي.

**الفواتير والمدفوعات والأرصدة:** الفواتير = صفوف الفاتورة في VendTrans بمبالغها الموقّعة — مرتجعات وخصومات APCHV/VENINV بتخصم منها. المدفوعات = صفوف الدفعة، والإشارة بتتحدد من الداتا نفسها (مش مفترضة): المجاميع الموقّعة بتتجمع الأول، وبعدها الإجماليات بالمقدار (الفواتير = `|مجموع الفواتير الموقّع|`، المدفوعات = `|مجموع المدفوعات الموقّع|`)، والرصيد = الفواتير − المدفوعات. **الشيك المرتجع VCHECK بيخصم من المدفوعات:** لو صف VCHECK إشارته زي الدفعات العادية بيتقلب قبل الجمع، فبينقّص الإجمالي بدل ما يتضاف كدفعة جديدة؛ ولو AX مسجّله أصلًا بالإشارة المعاكسة بيتساب زي ما هو (هو أصلًا بيخصم).

**تفاصيل الحركات:** الـ payload فيه `vendTransRows` — كل صف VendTrans قابل للاستخدام، حركة حركة: `[vendorIdx, transDate, transType, invoice, voucher, amountMST, amountCur, dueDate, settledAmountMST, closed]`، والمبلغ `AmountMST` محفوظ بالإشارة اللي AX سجّلها زي ما هي، من غير اختراع إشارة. تبويب «كشوف الموردين» بيعرض جدول الحركات ده (تاريخ، نوع الحركة، الفاتورة، القيد، المبلغ، الاستحقاق، المُسوّى، مغلق، والرصيد الجاري حركة حركة)، مع بحث بالمورد، وفوقه التجميعات (`supplierRows` و`supplierMonthlyRows`). و`paymentsSource` في الـ payload بيسجّل أي كيان اشتغل، و`vendTransSigns` بيسجّل إشارة الفواتير والمدفوعات في البيئة دي عشان الرصيد الجاري يتحسب صح.

**لو مفيش ولا كيان اشتغل:** المحدّث بيسجّل `PAYMENTS_ENTITY_NOT_FOUND: tried ...` وبيرجع للفواتير من `PurchaseOrderLines` والمدفوعات `null` (بتظهر «—»، مش صفر). الحل وقتها: اسأل مسؤول AX ينشر كيان VendTrans مخصص ويخليه Public، أو راجع `/data/$metadata` على بيئة AX وشوف الكيانات المتاحة فعلًا.

## الدخول والتشفير

نفس طريقة الداشبوردات التانية: الدخول بباسوورد، والبيانات مشفرة (PBKDF2 بعدد 310000 + AES-GCM، مع ضغط gzip قبل التشفير) ولا توجد بيانات نصية مكشوفة في الريبو. ملف `snap.json` بصيغة `{s, n: 310000, i, c}`.

## التحديث التلقائي

مهمة GitHub Actions «Update AX snapshot» بتشتغل كل 10 دقائق (جدول `3,13,23,33,43,53`)، وعمليًا تشغيل GitHub المجدول بيكون كل ساعة تقريبًا. السكربت `scripts/update-from-ax.mjs` (Node بدون أي مكتبات خارجية) بيجيب توكن من Microsoft ببيانات التطبيق، ويقرا كيانات OData: **العملاء من `CustomersV3` (التشغيلة دي عملاء بس)**، وباقي الكيانات متوقفة مؤقتاً: `SalesOrderLines` و`PurchaseOrderLines` و`VendorsV2` و`ProductsV2` و`InventoryOnHandAggregatedByWarehouse`، **وكشف حساب الموردين كاملًا من VendTrans** (بيجرّب `VendTransBiEntity` ثم `CustVendTrans` ثم `VendTransCDREntity` ثم `VendorPaymentJournalLineSettledInvoiceEntity` / `VendPaymentBIVendTransOpen` ثم `VendorInvoiceTransactions` / `VendInvoiceJour`)، ويجمّعها وينشر `snap.json` المشفرة و`updater-status.json`. الصفحة المفتوحة بتفحص `snap.json` كل دقيقة وتتحدث لوحدها من غير ما تحتاج تحديث يدوي.

## GitHub Secrets المطلوبة

قبل أول تشغيل، حط الـ Secrets دي في الريبو (Settings → Secrets and variables → Actions) — أسماء بس، من غير ما تكتب أي قيمة هنا أو في أي ملف:

- `AX_TENANT_ID`
- `AX_CLIENT_ID`
- `AX_CLIENT_SECRET`
- `AX_SERVER` — رابط بيئة AX الخاص بك (يُحفظ كـ Secret، ولا يُكتب في أي ملف)
- `DASHBOARD_PASSWORD` — باسوورد المشاهدة، نفس باسوورد الداشبوردات التانية

## أول تشغيل

1. أنشئ الريبو `ax-dashboard` وفعّل GitHub Pages (Deploy from a branch، main، / root).
2. حط الـ 5 Secrets اللي فوق.
3. شغّل «Update AX snapshot» يدويًا مرة واحدة من Actions → Run workflow.
4. أول تشغيل ناجح بيستبدل ملف `snap.json` المؤقت بالنسخة المشفرة من AX، وبعدها الداشبورد يفتح بالباسوورد.

الرابط بعد تفعيل Pages: https://mahmoudmrsf92.github.io/ax-dashboard/

## التصدير

زرار «تصدير إكسيل» بينزّل جدول العرض الحالي كملف xlsx من المتصفح.
