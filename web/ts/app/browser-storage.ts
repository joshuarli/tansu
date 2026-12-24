export type ClientStorageFailureKind = "unavailable" | "quota" | "transaction" | "corrupt";

export class ClientStorageFailureError extends Error {
  readonly kind: ClientStorageFailureKind;

  constructor(kind: ClientStorageFailureKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClientStorageFailureError";
    this.kind = kind;
  }
}

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

export function storageFailure(error: unknown): ClientStorageFailureError {
  if (error instanceof ClientStorageFailureError) {
    return error;
  }
  const name = error instanceof DOMException ? error.name : "";
  return new ClientStorageFailureError(name === "QuotaExceededError" ? "quota" : "transaction", "Browser storage operation failed", { cause: error });
}
