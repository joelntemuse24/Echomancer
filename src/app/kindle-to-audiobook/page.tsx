import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Kindle to audiobook · Sonalit",
  description:
    "Turn a DRM-free Kindle file (MOBI, AZW, or AZW3) into a natural-sounding audiobook. DRM-protected Kindle purchases and KFX files are not supported.",
  path: "/kindle-to-audiobook",
});

const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass =
  "mt-4 space-y-4 text-[15px] leading-relaxed text-muted-foreground";

export default function KindleToAudiobookPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Turn a DRM-free Kindle file into an audiobook
        </h1>
        <div className={`${bodyClass} mt-6`}>
          <p>
            If you have a Kindle book in a DRM-free MOBI, AZW, or AZW3 file,
            Sonalit can turn it into an audiobook. Upload the file, choose a
            voice, and the opening starts playing within seconds while the
            rest is generated. The finished audiobook is yours to keep and
            download.
          </p>
          <p>
            This covers the Kindle files people most often already have on
            hand: personal documents, public-domain books, and editions sold
            by publishers without digital locks.
          </p>
        </div>

        <section aria-labelledby="kindle-which-work" className="mt-12">
          <h2 id="kindle-which-work" className={headingClass} style={{ fontWeight: 300 }}>
            Which Kindle files work
          </h2>
          <div className={bodyClass}>
            <ul className="list-disc space-y-2 pl-5">
              <li>
                <strong className="text-foreground">MOBI</strong> files without
                DRM.
              </li>
              <li>
                <strong className="text-foreground">AZW</strong> files without
                DRM.
              </li>
              <li>
                <strong className="text-foreground">AZW3</strong> files without
                DRM.
              </li>
            </ul>
            <p>
              Where the file&rsquo;s table of contents is present, it becomes
              the audiobook&rsquo;s chapters, so moving around by ear works
              the way it does on your reader.
            </p>
            <p>
              Not sure which kind you have? Check the file extension: a file
              ending in <span className="text-foreground">.mobi</span>,{" "}
              <span className="text-foreground">.azw</span>, or{" "}
              <span className="text-foreground">.azw3</span> is one of the
              supported formats — as long as that copy carries no DRM. Files
              you wrote yourself, converted from your own documents, or
              downloaded as public-domain or DRM-free editions are the usual
              examples that work.
            </p>
          </div>
        </section>

        <section aria-labelledby="kindle-which-dont" className="mt-12">
          <h2 id="kindle-which-dont" className={headingClass} style={{ fontWeight: 300 }}>
            Which ones do not
          </h2>
          <div className={bodyClass}>
            <p>
              DRM-protected Kindle store purchases do not work. Those files
              are locked to your Kindle account and reader, and Sonalit cannot
              read them — uploading one will fail with a message explaining
              that the file is DRM-protected.
            </p>
            <p>
              KFX files do not work either. KFX is a newer Kindle format that
              Sonalit does not read. If your copy is KFX, look for the same
              book in a DRM-free MOBI, AZW, or AZW3 edition — publishers and
              the authors&rsquo; own stores often sell one — or in EPUB or PDF.
            </p>
            <p>
              Only upload Kindle files you are entitled to convert, and use
              the audiobook for your own listening.
            </p>
          </div>
        </section>

        <section aria-labelledby="kindle-how" className="mt-12">
          <h2 id="kindle-how" className={headingClass} style={{ fontWeight: 300 }}>
            How it works
          </h2>
          <ol className="list-decimal space-y-2 pl-5 mt-4 text-[15px] leading-relaxed text-muted-foreground">
            <li>Upload your DRM-free Kindle file from the home page.</li>
            <li>Choose a narrator voice, or clone your own.</li>
            <li>
              Listen in your browser as the audiobook is generated, then
              download the complete file when it is ready.
            </li>
          </ol>
          <div className={bodyClass}>
            <p>
              <Link
                href="/"
                className="inline-flex h-11 items-center rounded-full bg-foreground px-5 text-sm text-background transition-opacity hover:opacity-85"
              >
                Turn a Kindle file into an audiobook
              </Link>
            </p>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
