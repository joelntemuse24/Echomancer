import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "EPUB to audiobook · Sonalit",
  description:
    "Upload a DRM-free EPUB and turn it into a natural-sounding audiobook. Start listening within seconds while the rest is generated, with chapters from the book's table of contents.",
  path: "/epub-to-audiobook",
});

const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass =
  "mt-4 space-y-4 text-[15px] leading-relaxed text-muted-foreground";

export default function EpubToAudiobookPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Turn an EPUB into an audiobook
        </h1>
        <div className={`${bodyClass} mt-6`}>
          <p>
            An EPUB is an ebook made of structured text, which makes it a
            natural starting point for an audiobook. Upload your EPUB to
            Sonalit, choose a voice, and you can start listening within
            seconds while the rest of the book is generated in the background.
            When it is finished, the complete audiobook is yours to download.
          </p>
          <p>
            Sonalit reads the book the way your ebook reader does — chapter
            by chapter, in order — so novels, non-fiction, and textbooks all
            carry over well.
          </p>
        </div>

        <section aria-labelledby="epub-what-works" className="mt-12">
          <h2 id="epub-what-works" className={headingClass} style={{ fontWeight: 300 }}>
            What works well
          </h2>
          <div className={bodyClass}>
            <p>
              DRM-free EPUB files work best, including EPUBs bought without
              digital locks or downloaded from libraries and publishers that
              offer them openly. The book&rsquo;s own table of contents becomes
              the audiobook&rsquo;s chapters, so you can move between chapters
              as easily by ear as on the page.
            </p>
            <p>
              Pictures, covers, and decorative images are part of the ebook
              file, not the narration: Sonalit reads the text and leaves the
              artwork behind. Books whose meaning lives mainly in images —
              picture books, heavily illustrated art books, and fixed-layout
              editions — will therefore make poorer audiobooks than
              text-led ones.
            </p>
            <p>
              Long books are where this earns its keep. A textbook, a long
              novel, or a complete set of essays takes as long to generate as
              it takes, but you are listening to the opening within seconds
              and the later chapters arrive while you listen — so the wait
              never sits in front of you, only behind you.
            </p>
          </div>
        </section>

        <section aria-labelledby="epub-before-upload" className="mt-12">
          <h2 id="epub-before-upload" className={headingClass} style={{ fontWeight: 300 }}>
            Before you upload
          </h2>
          <div className={bodyClass}>
            <p>
              DRM-protected EPUB copies cannot be read and will not upload
              successfully. If your copy opens in an ordinary reader without
              asking you to authorise it, it is the DRM-free kind Sonalit
              needs.
            </p>
            <p>
              Only upload EPUBs you are entitled to convert, and use the
              audiobook for your own listening.
            </p>
          </div>
        </section>

        <section aria-labelledby="epub-how" className="mt-12">
          <h2 id="epub-how" className={headingClass} style={{ fontWeight: 300 }}>
            How it works
          </h2>
          <ol className="list-decimal space-y-2 pl-5 mt-4 text-[15px] leading-relaxed text-muted-foreground">
            <li>Upload your EPUB from the home page.</li>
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
                Turn an EPUB into an audiobook
              </Link>
            </p>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
