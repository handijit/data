/**
 * Every sentence the package may show a user, in Turkish, in one place. Each factory takes a
 * `texts` option that replaces any of them (a program in another language, or with its own
 * wording); what it leaves out stays as written here.
 */
export const DATA_TEXTS = {
  /** What the data process answers when the disk or the data file fails under it. */
  host: {
    corrupt:
      "Veri dosyası okunamıyor; program kayıtları değiştirmemek için durdu. Programı yeniden açın: son yedeği geri yüklemeyi önerecek.",
    diskFull:
      "Diskte yer kalmadı; işlem kaydedilmedi, kayıtlarınız olduğu gibi duruyor. Diskte yer açıp yeniden deneyin.",
    backupDiskFull:
      "Yedek yazılamadı: hedef diskte yer kalmadı. Diskte yer açın ya da Ayarlar › Veri ve yedek’ten başka bir klasör seçin; kayıtlarınız olduğu gibi duruyor.",
    damagedBackup: "Bu yedeğin veri dosyası bozuk; başka bir yedek seçin.",
    migrationDiskFull:
      "Program verinizi yeni sürüme taşımadan önce yedeğini alamadı: diskte yer kalmadı. Diskte yer açıp programı yeniden açın; kayıtlarınız olduğu gibi duruyor.",
    readOnly:
      "Veri klasörüne yazılamıyor: klasör ya da veri dosyası salt okunur, ya da bu kullanıcının yazma izni yok. Kayıtlarınız değiştirilmedi. Klasöre yazma izni verin (salt okunur bir diskteyse yazılabilir bir diske taşıyın), sonra programı yeniden açın.",
    backupReadOnly:
      "Yedek yazılamadı: hedef klasör salt okunur ya da bu kullanıcının yazma izni yok. Klasöre yazma izni verin ya da Ayarlar › Veri ve yedek’ten başka bir klasör seçin; kayıtlarınız olduğu gibi duruyor.",
    schemaTooNew:
      "Veri dosyası programın daha yeni bir sürümüyle yazılmış; bu sürüm onu açamaz. Kayıtlarınız değiştirilmedi. Açmak için programı güncelleyin.",
    notInitialised: "Veri dosyası açılmadı. Programı kapatıp yeniden açın.",
  },
  /** What main says when the data process does not answer. */
  client: {
    timeout:
      "Veri işlemi çok uzun sürdü ve durduruldu; kaydedilmedi. Yeniden deneyin.",
    processExit:
      "Veri süreci beklenmedik biçimde kapandı; işlem kaydedilmedi. Yeniden deneyin; sürerse programı kapatıp açın.",
    processStart:
      "Veri süreci başlatılamadı. Programı kapatıp açın; sürerse diskte yer olduğunu ve veri klasörünün yazılabildiğini denetleyin.",
  },
  /** The backups: taking, listing, checking and restoring them. */
  backup: {
    diskFull:
      "Diskte yer kalmadı; işlem kaydedilmedi, kayıtlarınız olduğu gibi duruyor. Diskte yer açıp yeniden deneyin.",
    backupDiskFull:
      "Yedek yazılamadı: hedef diskte yer kalmadı. Diskte yer açın ya da Ayarlar › Veri ve yedek’ten başka bir klasör seçin; kayıtlarınız olduğu gibi duruyor.",
    backupTooLarge:
      "Veri dosyası tek bir yedek dosyasının alabileceğinden (4 GB) büyük. Destek için bize yazın; bu arada veri klasörünü program kapalıyken kopyalayın.",
    damagedBackup: "Bu yedeğin veri dosyası bozuk; başka bir yedek seçin.",
    extraFolderFailed: (reason: string): string =>
      `Son yedeğin ikinci kopyası klasöre yazılamadı (${reason}). Disk takılı mı, yer var mı bakın ya da başka bir klasör seçin.`,
    notABackup: "Bu dosya bu programın yedeği değil.",
    wrongProgram: (name: string): string =>
      `Bu yedek “${name}” programına ait; bu programda açılamaz.`,
    newerBackup:
      "Bu yedek programın daha yeni bir sürümüyle alınmış. Önce programı güncelleyin.",
    passwordRequired:
      "Bu yedek parolayla korunuyor. Geri yüklemek için yedeği alırken kullanılan parolayı girin.",
    wrongPassword:
      "Parola yanlış; yedek açılamadı. Yedeği alırken kullanılan parolayı girin.",
    upgradeFailed:
      "Bu eski sürüm yedeği bu sürüme yükseltilemedi; kayıtlarınız olduğu gibi duruyor. Tanılama paketini oluşturup bize gönderin.",
    passwordWarning:
      "Parolayı unutursanız bu parolayla alınan yedekler hiçbir yolla açılamaz; parolayı güvenli bir yerde saklayın.",
  },
  /** Why a spreadsheet could not be read. */
  sheet: {
    saveAs:
      "Lütfen dosyayı Excel’de “Farklı Kaydet” ile .xlsx ya da .csv olarak kaydedip yeniden deneyin.",
    encrypted:
      "Dosya parola korumalı. Parolayı kaldırın, ardından yeniden deneyin.",
    unsupported: "Bu dosya biçimi desteklenmiyor.",
    tooLarge: (maxMegabytes: number, maxRows: number): string =>
      `Dosya çok büyük. En fazla ${String(maxMegabytes)} MB ve ` +
      `${maxRows.toLocaleString("tr-TR")} satır içe aktarılabilir; dosyayı bölüp yeniden deneyin.`,
    corrupt:
      "Dosya okunamadı; bozuk ya da eksik olabilir. Dosyayı Excel’de açıp yeniden kaydetmeyi deneyin.",
  },
  /** The import pipeline's refusals and an undo's reasons. */
  importer: {
    hasErrors: (count: number): string =>
      `${String(count)} satırda hata var; düzeltip yeniden deneyin.`,
    batchNotFound: "İçe aktarma bulunamadı.",
    alreadyUndone: "Bu içe aktarma zaten geri alınmış.",
    undoFailed: "Geri alınamadı.",
    keyMissing: "Eşleştirme anahtarı boş; satır alınmadı.",
    keyRepeated:
      "Bu anahtar dosyada daha önceki bir satırda da var; satırı düzeltin ya da silin.",
    keyAmbiguous:
      "Bu anahtarla birden çok kayıt eşleşti; hangisinin güncelleneceği belli değil.",
    keyNotFound: "Bu anahtarla eşleşen kayıt yok.",
    changedSince:
      "Kayıt içe aktarmadan sonra değiştirildiği ya da silindiği için geri alınmadı.",
  },
  /** What a service bridge answers when it refuses a call without running it. */
  service: {
    unknownMethod:
      "Bu işlem tanınmadı; program bileşenleri farklı sürümlerde olabilir. Programı kapatıp açın; sürerse programı güncelleyin.",
    invalidInput:
      "Gönderilen bilgi eksik ya da hatalı olduğu için işlem yapılmadı. Formu denetleyip yeniden deneyin.",
    forbidden:
      "Bu pencere bu işlemi yapamaz. Programı kapatıp açın; sürerse destek ekibine yazın.",
    readOnly:
      "Program salt okunur kipte: kayıtlarınızı görebilir, yedek alabilir ve dışa aktarabilirsiniz, ama yeni kayıt yazılamaz. Yazmak için aboneliğinizi başlatın ya da yenileyin.",
  },
  /** The record store's refusals (common columns, optimistic lock, soft delete, tree). */
  store: {
    notFound:
      "Kayıt bulunamadı; silinmiş ya da başka bir yerde kaldırılmış olabilir. Listeyi yenileyin.",
    versionConflict:
      "Bu kayıt siz düzenlerken başka bir yerde değiştirildi. Kaydın son hâlini açıp değişikliğinizi yeniden yapın.",
    deleted:
      "Bu kayıt silinmiş. Değiştirmek için önce Çöp kutusundan geri getirin.",
    notDeleted: "Bu kayıt silinmemiş; geri getirilecek bir şey yok.",
    documentFinal:
      "Kesinleşmiş belge değiştirilemez. Düzeltmek için iptal ya da iade belgesi düzenleyin.",
    treeCycle:
      "Bir kayıt kendi altındaki bir kaydın altına taşınamaz. Başka bir üst kayıt seçin.",
    fieldUnreadable:
      "Şifreli bir alan bu bilgisayarın anahtarıyla açılamadı. Yedeği aldığınız bilgisayarda açın ya da yedek parolasıyla geri yükleyin.",
    undoNotPossible:
      "Bu işlem geri alınamaz: hareket ve kesinleşmiş kayıtlar değişmez. Düzeltmek için ters kayıt yazın.",
    undone: "Geri alındı",
    archiveInvalid:
      "Bu dosya bu programın açık biçimli arşivi değil ya da bozuk. Programın “Dışa aktar › Tam arşiv” ile aldığı .zip dosyasını seçin.",
    archiveKeyMismatch:
      "Arşivdeki şifreli alanlar bu firma dosyasının anahtarıyla açılamıyor. Arşivi alındığı firma dosyasına geri yükleyin ya da arşivi hassas alanlar açık olarak yeniden dışa aktarın.",
    archiveLedgerChanged:
      "Arşivdeki bir hareket kaydı bu dosyadaki aynı kayıttan farklı; hareket kayıtları değişmediği için arşiv geri yüklenmedi. Arşivin bu firma dosyasından alındığını denetleyin ya da destek ekibine yazın.",
    archiveReference:
      "Arşivdeki bazı kayıtlar bu dosyaya eklenemeyen bir kayda bağlı olduğu için arşiv geri yüklenmedi. Çakışan kaydı düzeltip yeniden deneyin ya da arşivi yeniden dışa aktarın.",
    archiveRestored: "Arşivden geri yüklendi",
    profileNameTaken:
      "Bu adla kayıtlı bir içe aktarma biçimi var. Başka bir ad verin ya da var olanı güncelleyin.",
  },
  /** How a cell reads in a wizard's sample. */
  cells: {
    true: "Doğru",
    false: "Yanlış",
  },
} as const;

/** The shape of `DATA_TEXTS`, each group with plain `string` values. */
export type DataTexts = {
  host: Record<keyof (typeof DATA_TEXTS)["host"], string>;
  client: Record<keyof (typeof DATA_TEXTS)["client"], string>;
  backup: Omit<
    Record<keyof (typeof DATA_TEXTS)["backup"], string>,
    "extraFolderFailed" | "wrongProgram"
  > & {
    extraFolderFailed: (reason: string) => string;
    wrongProgram: (name: string) => string;
  };
  sheet: Omit<
    Record<keyof (typeof DATA_TEXTS)["sheet"], string>,
    "tooLarge"
  > & {
    tooLarge: (maxMegabytes: number, maxRows: number) => string;
  };
  importer: Omit<
    Record<keyof (typeof DATA_TEXTS)["importer"], string>,
    "hasErrors"
  > & { hasErrors: (count: number) => string };
  service: Record<keyof (typeof DATA_TEXTS)["service"], string>;
  store: Record<keyof (typeof DATA_TEXTS)["store"], string>;
  cells: Record<keyof (typeof DATA_TEXTS)["cells"], string>;
};
