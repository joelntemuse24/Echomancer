import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "About · Sonalit",
  description:
    "Sonalit turns your documents — PDF, EPUB, Word, text, and DRM-free Kindle files — into natural-sounding audiobooks you can start listening to in seconds.",
  path: "/about",
});

const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass =
  "mt-4 space-y-4 text-[15px] leading-relaxed text-muted-foreground";

export default function AboutPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          About Sonalit
        </h1>
        <div className={`${bodyClass} mt-6`}>
          <p>
            Sonalit turns documents you already have — PDF, EPUB, Word, text,
            and DRM-free Kindle files — into natural-sounding audiobooks.
            Upload a book and you can start listening within seconds, while
            the rest of the audiobook is generated in the background.
          </p>
        </div>

        <section aria-labelledby="how-it-works" className="mt-12">
          <h2 id="how-it-works" className={headingClass} style={{ fontWeight: 300 }}>
            How it works
          </h2>
          <ol className="mt-6 space-y-6">
            <li>
              <h3 className="text-[15px] font-medium text-foreground">
                1. Upload your document
              </h3>
              <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
                Choose a PDF, EPUB, Word file, text file, or DRM-free Kindle
                file (MOBI, AZW, or AZW3) — or paste text or a link instead.
                Only upload files you are entitled to use.
              </p>
            </li>
            <li>
              <h3 className="text-[15px] font-medium text-foreground">
                2. Choose a voice
              </h3>
              <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
                Pick one of the built-in narrators, or clone a voice from a
                short recording and have your books read in it.
              </p>
            </li>
            <li>
              <h3 className="text-[15px] font-medium text-foreground">
                3. Listen as it is made
              </h3>
              <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
                The opening plays almost straight away, chapter by chapter,
                while the rest is generated. When the whole book is ready,
                you can download it as a single audiobook file too.
              </p>
            </li>
          </ol>
        </section>

        <section aria-labelledby="why-we-built-it" className="mt-12">
          <h2
            id="why-we-built-it"
            className={headingClass}
            style={{ fontWeight: 300 }}
          >
            Why we built it
          </h2>
          <div className={bodyClass}>
            <p>
              We built Sonalit because turning a document you already have
              into something you can listen to should be simple. Plenty of
              useful reading — reports, drafts, older books, documents that
              never got an audiobook edition — is only available as text.
              With Sonalit, if you have the document, you can have the
              audiobook, without waiting for anyone to publish one.
            </p>
            <p>
              We keep the service plain on purpose: upload a document, choose
              a voice, and listen. Your books stay in your library, with
              chapters you can move around as easily in audio as on the page.
            </p>
          </div>
        </section>

        <section aria-labelledby="try-it" className="mt-12">
          <h2 id="try-it" className={headingClass} style={{ fontWeight: 300 }}>
            Try it
          </h2>
          <div className={bodyClass}>
            <p>
              Bring a document and hear the opening within seconds.
            </p>
            <p>
              <Link
                href="/"
                className="inline-flex h-11 items-center rounded-full bg-foreground px-5 text-sm text-background transition-opacity hover:opacity-85"
              >
                Make an audiobook
              </Link>
            </p>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
