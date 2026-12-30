import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "PDF to audiobook · Sonalit",
  description:
    "Upload a PDF and turn it into a natural-sounding audiobook. Start listening within seconds while the rest is generated. Works with text-based books, reports, and articles.",
  path: "/pdf-to-audiobook",
});

const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass =
  "mt-4 space-y-4 text-[15px] leading-relaxed text-muted-foreground";

export default function PdfToAudiobookPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Turn a PDF into an audiobook
        </h1>
        <div className={`${bodyClass} mt-6`}>
          <p>
            If a book, report, or article exists for you as a PDF, Sonalit can
            turn it into an audiobook you listen to in your browser. Upload
            the PDF, choose a voice, and the opening starts playing within
            seconds — the rest of the book is generated while you listen, and
            the finished audiobook is yours to download as a single file.
          </p>
          <p>
            That makes Sonalit a good fit for the reading that never gets an
            audiobook edition: the out-of-print book on your drive, the long
            report you need to get through on a walk, the manual you would
            rather hear than skim.
          </p>
        </div>

        <section aria-labelledby="pdf-what-works" className="mt-12">
          <h2 id="pdf-what-works" className={headingClass} style={{ fontWeight: 300 }}>
            What works well
          </h2>
          <div className={bodyClass}>
            <p>
              PDFs with a real text layer work best — most books, articles,
              reports, and documents exported from a word processor qualify.
              If you can select and copy the text in your PDF reader, Sonalit
              can read it too.
            </p>
            <p>
              Where the PDF carries an outline or bookmarks, Sonalit uses
              them as chapters, so you can jump around the audiobook the way
              you would jump around the document. Where there is no outline,
              clear chapter headings in the text are used instead. Page
              numbers and running headers are left out of the narration where
              we can detect them, so they are not read aloud every few pages.
            </p>
          </div>
        </section>

        <section aria-labelledby="pdf-before-upload" className="mt-12">
          <h2 id="pdf-before-upload" className={headingClass} style={{ fontWeight: 300 }}>
            Before you upload
          </h2>
          <div className={bodyClass}>
            <p>
              Scanned pages and photographs of pages have no text to read
              until they are recognised, and results from them are often
              poor. If your PDF is a scan, look for a version with selectable
              text, or use a tool you trust to add a text layer first.
            </p>
            <p>
              Large PDFs are fine. Long books simply take longer to finish
              generating, but you will be listening to the opening while the
              rest is made.
            </p>
          </div>
        </section>

        <section aria-labelledby="pdf-how" className="mt-12">
          <h2 id="pdf-how" className={headingClass} style={{ fontWeight: 300 }}>
            How it works
          </h2>
          <ol className="list-decimal space-y-2 pl-5 mt-4 text-[15px] leading-relaxed text-muted-foreground">
            <li>Upload your PDF from the home page.</li>
            <li>Choose a narrator voice, or clone your own.</li>
            <li>
              Listen in your browser as the audiobook is generated, then
              download the complete file when it is ready.
            </li>
          </ol>
          <div className={bodyClass}>
            <p>
              Only upload PDFs you are entitled to convert, and use the
              audiobook for your own listening.
            </p>
            <p>
              <Link
                href="/"
                className="inline-flex h-11 items-center rounded-full bg-foreground px-5 text-sm text-background transition-opacity hover:opacity-85"
              >
                Turn a PDF into an audiobook
              </Link>
            </p>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
