import { requestResult, storageFailure, transactionDone } from "./browser-storage.ts";
import type { ServerIdentity } from "./identity.ts";

const DATABASE_VERSION = 1;
const PHOTOS = "photos";
const IMAGES = "images";

/** Why a photo stays out: this browser cannot open it, or the server refused it. */
export type PhotoProblem = "unreadable" | "refused";

/** A chosen photo that is not a note yet. Every step it has passed is stored, so a repeated step changes nothing. */
export type StoredPhoto = {
  /** Also the mutation ID that creates its note. */
  id: string;
  order: number;
  name: string;
  takenAtMs: number;
  imageMutationId: string;
  /** True once the stored image is the one to upload. */
  isConverted: boolean;
  /** The note to create, known once the server has the image. */
  note: { path: string; content: string } | null;
  problem: PhotoProblem | null;
};

export type PhotoStore = {
  /** In the order they were chosen. */
  all: () => Promise<StoredPhoto[]>;
  /** The chosen file, then the WebP image made from it. */
  image: (id: string) => Promise<Blob>;
  /** Without an image, the stored one stays. */
  put: (photo: StoredPhoto, image?: Blob) => Promise<void>;
  remove: (id: string) => Promise<void>;
  close: () => Promise<void>;
};

type StoredImage = { type: string; bytes: ArrayBuffer };

/** Each server and vault has its own database. It holds bytes, because WebKit stores no blobs in a private window. */
export class IndexedDbPhotoStore implements PhotoStore {
  private readonly name: string;
  private connection: Promise<IDBDatabase> | null = null;

  constructor({ serverInstanceId, vaultId }: ServerIdentity) {
    this.name = `tansu-photos:${JSON.stringify([serverInstanceId, vaultId])}`;
  }

  async all(): Promise<StoredPhoto[]> {
    const photos = await this.within("readonly", (transaction) =>
      requestResult<StoredPhoto[]>(transaction.objectStore(PHOTOS).getAll()));
    return photos.toSorted((left, right) => left.order - right.order);
  }

  async image(id: string): Promise<Blob> {
    const image = await this.within("readonly", (transaction) =>
      requestResult<StoredImage | undefined>(transaction.objectStore(IMAGES).get(id)));
    if (image === undefined) throw new Error("The image of a photo is missing");
    return new Blob([image.bytes], { type: image.type });
  }

  async put(photo: StoredPhoto, image?: Blob): Promise<void> {
    const stored = image === undefined ? null : { type: image.type, bytes: await image.arrayBuffer() };
    await this.within("readwrite", async (transaction) => {
      if (stored !== null) transaction.objectStore(IMAGES).put(stored, photo.id);
      await requestResult(transaction.objectStore(PHOTOS).put(photo));
    });
  }

  async remove(id: string): Promise<void> {
    await this.within("readwrite", async (transaction) => {
      transaction.objectStore(IMAGES).delete(id);
      await requestResult(transaction.objectStore(PHOTOS).delete(id));
    });
  }

  async close(): Promise<void> {
    const connection = await this.connection?.catch(() => null);
    connection?.close();
    this.connection = null;
  }

  private async within<T>(mode: IDBTransactionMode, work: (transaction: IDBTransaction) => Promise<T>): Promise<T> {
    let transaction: IDBTransaction;
    try {
      this.connection ??= this.connect();
      transaction = (await this.connection).transaction([PHOTOS, IMAGES], mode, { durability: "strict" });
    } catch (error) {
      this.connection = null;
      throw storageFailure(error);
    }
    try {
      const [result] = await Promise.all([work(transaction), transactionDone(transaction)]);
      return result;
    } catch (error) {
      throw storageFailure(error);
    }
  }

  private async connect(): Promise<IDBDatabase> {
    const request = indexedDB.open(this.name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(PHOTOS, { keyPath: "id" });
      request.result.createObjectStore(IMAGES);
    };
    return requestResult(request);
  }
}
