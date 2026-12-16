# FLORA Firestore Security Specification (Phase 0)

## 1. Data Invariants

1. **Strict PII & Account Isolation**: Every user profile (`/users/{userId}`) and all subcollections (`scanReports`, `cartItems`, `orders`, `chatMessages`, `inquiries`) are readable, listable, and writable ONLY by the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`).
2. **Parent Existence (Master Gate)**: Subcollection documents (`scanReports`, `cartItems`, `orders`, `chatMessages`, `inquiries`) can only be created or updated when the parent `/users/{userId}` document exists and belongs to the caller.
3. **Immutable Ownership & Temporal Integrity**: `uid`/`ownerId` and `createdAt` can never change after creation. `createdAt == request.time` on create; `updatedAt == request.time` on create and update.
4. **Order Terminal State Locking & Payment Integrity**: Once an order reaches `deliveryStatus` of `'delivered'` or `'cancelled'`, no client update is permitted. Farmers can only cancel eligible orders (`placed` or `confirmed`) via an explicit action branch (`affectedKeys().hasOnly(['deliveryStatus', 'updatedAt'])`) and cannot forge `paymentStatus` or `totalInr` after creation.
5. **Bounded Payload Sizes**: Every string, ID (`^[a-zA-Z0-9_\-]+$`, max 128 chars), and array (`savedCropIds <= 10`, `wishlistProductIds <= 25`, `savedDiseaseIds <= 30`, symptom arrays `<= 10`) is strictly bounded to prevent storage exhaustion.

## 2. The "Dirty Dozen" Attack Payloads (Must Return PERMISSION_DENIED)

1. **Cross-User PII Read**: User B attempts `get /users/userA` -> DENIED.
2. **Unverified Email Write**: Authenticated user with `email_verified: false` writes `/users/uid` -> DENIED.
3. **Shadow Field Injection on Profile**: Create `/users/uid` with extra field `isAdmin: true` -> DENIED (`keys().hasOnly(...)`).
4. **Owner Spoofing on ScanReport**: Create `/users/userA/scanReports/rep1` with `ownerId: "userB"` -> DENIED.
5. **Path ID Poisoning**: Create `/users/userA/cartItems/bad..id$123` -> DENIED (`isValidId`).
6. **Client Timestamp Forgery**: Create `/users/userA/scanReports/rep1` with past `createdAt` instead of `request.time` -> DENIED.
7. **Unbounded Array Stuffing**: Update `/users/userA` with 50 items in `savedCropIds` -> DENIED (`size() <= 10`).
8. **Cart Quantity Poisoning**: Create `/users/userA/cartItems/item1` with `quantity: 0` or `quantity: 9999` -> DENIED (`1..50`).
9. **Order Price Tampering After Creation**: Update `/users/userA/orders/ord1` changing `totalInr: 1` -> DENIED (`affectedKeys().hasOnly(['deliveryStatus', 'updatedAt'])`).
10. **Order Terminal State Reopen**: Update `/users/userA/orders/ord1` where existing `deliveryStatus == 'cancelled'` to `'placed'` -> DENIED.
11. **Oversized Chat Text Exhaustion**: Create `/users/userA/chatMessages/msg1` with 10,000-char string -> DENIED (`size() <= 2500`).
12. **Blanket Unscoped List Attempt**: User B attempts `list /users/userA/orders` -> DENIED.
