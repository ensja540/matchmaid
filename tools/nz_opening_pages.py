# -*- coding: utf-8 -*-
"""Pages for the New Zealand cities Match Maid is opening in.

    python tools/nz_opening_pages.py

Two pages per city:

  /cleaners/<slug>       for households - "house cleaners in Dunedin"
  /cleaning-jobs/<slug>  for cleaners   - "cleaning jobs in Dunedin"

Why a separate generator from nz_city_page.py. Those pages are for cities with
real supply: they publish the rate range cleaners there actually advertise and
link a tier of suburb pages. These cities are new, so neither exists yet, and
a page claiming either would be making it up. Same head, header and footer
(imported, not copied), so the reader cannot tell the tiers apart - only the
claims differ.

THE RULE FOR THIS FILE: nothing here may imply there are cleaners listed in a
city. The household page says Match Maid is opening, that cleaners are joining,
and sends the reader to a search that shows exactly who covers their suburb -
which may be nobody yet, and the search says so. No local rate figures, no
AggregateOffer in the JSON-LD, no review counts. When a city gets real supply,
move it to CITIES in nz_city_page.py and give it the full page.

Decided 2 December 2026 (Jack): open city pages for all main NZ cities, with a
cleaner-recruit page beside each, rather than waiting for supply first.
"""
import io
import json
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from site_config import nz_url
from nz_city_page import head, chrome_top, chrome_bottom, esc

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NL = '\n'

# slug, display name, region, [picker towns the search should open on] (the
# browse location picker's own names - Wellington is "Wellington City" there),
# the homes line for the household page, the local-knowledge line, and a few
# well-known suburbs to name in the copy (text only: no suburb pages yet).
OPENING = [
    ('wellington', 'Wellington', 'Wellington', ['Wellington City', 'Lower Hutt', 'Upper Hutt', 'Porirua'],
     'Villas on steep sections, apartments in Te Aro and family homes out through the Hutt.',
     'A lot of Wellington homes are up a flight of steps from the street, with parking that takes '
     'local knowledge. A cleaner who already works your suburb has worked that out.',
     ['Te Aro', 'Kelburn', 'Karori', 'Island Bay', 'Petone']),
    ('hamilton', 'Hamilton', 'Waikato', ['Hamilton'],
     'Family homes, new subdivisions on the edges of the city and flats near the university.',
     'Hamilton is spread out, so the cleaner who lives near you is the one who will still be '
     'turning up on time in a year. Coverage is by suburb for exactly that reason.',
     ['Rototuna', 'Hillcrest', 'Chartwell', 'Flagstaff']),
    ('tauranga', 'Tauranga', 'Bay of Plenty', ['Tauranga'],
     'Family homes, beach houses and holiday rentals between guests.',
     'Sand gets into everything near the coast, and a holiday rental needs turning around between '
     'guests. A regular cleaner who knows the house does both faster.',
     ['Otumoetai', 'Bethlehem', 'Matua', 'Greerton']),
    ('dunedin', 'Dunedin', 'Otago', ['Dunedin'],
     'Old villas on the hills, student flats in North Dunedin and family homes in the suburbs.',
     'Older Dunedin homes can run cold and damp through winter, and condensation and mould are '
     'what a regular clean keeps on top of.',
     ['Roslyn', 'Mornington', 'St Clair', 'Andersons Bay']),
    ('queenstown', 'Queenstown', 'Otago', ['Queenstown'],
     'Holiday homes, short-stay rentals between guests and family homes from Frankton to Jacks '
     'Point.',
     'A short-stay changeover has a hard deadline, and Queenstown has a lot of them. Search for '
     'an Airbnb clean to see cleaners who do changeovers.',
     ['Frankton', 'Fernhill', 'Kelvin Heights', 'Jacks Point']),
    ('nelson', 'Nelson', 'Nelson', ['Nelson'],
     'Family homes, holiday rentals and lifestyle blocks around the bay.',
     'Nelson homes are spread across hills and along the coast. Cleaners pick the suburbs they '
     'travel to, so a search only shows people who will actually come to yours.',
     ['The Wood', 'Atawhai', 'Tahunanui', 'Stoke']),
    ('invercargill', 'Invercargill', 'Southland', ['Invercargill'],
     'Solid family homes, rentals and properties on the edge of town.',
     'Southland weather means mud at the door and a lot of time indoors. A regular clean is what '
     'stops a busy household falling behind.',
     ['Georgetown', 'Gladstone', 'Waikiwi', 'Windsor']),
    ('blenheim', 'Blenheim', 'Marlborough', ['Blenheim'],
     'Family homes, holiday rentals and lifestyle blocks out among the vineyards.',
     'Marlborough summers are dry and dusty. A regular slot with the same cleaner keeps a home on '
     'top of it instead of catching up.',
     ['Springlands', 'Redwoodtown', 'Witherlea', 'Mayfield']),
    ('palmerston-north', 'Palmerston North', 'Manawatu-Whanganui', ['Palmerston North'],
     'Family homes, student flats and rentals turning over between tenants.',
     'A lot of Palmerston North homes are rentals, and an end-of-tenancy clean is what gets the '
     'bond back. Search for one to see cleaners who do them.',
     ['Hokowhitu', 'Terrace End', 'Awapuni', 'Kelvin Grove']),
    ('napier-hastings', 'Napier and Hastings', "Hawke's Bay", ['Napier', 'Hastings'],
     'Character homes in Napier, family homes across Hastings, and lifestyle blocks in between.',
     "Napier and Hastings are two towns but one area for most cleaners. Search either and you'll "
     'see who covers your suburb.',
     ['Ahuriri', 'Taradale', 'Mahora', 'Akina']),
]


# A clean type AND a place is what makes /browse run the search on arrival, so
# the reader lands on the honest answer - who covers it, or "nobody yet".
def browse_link(town, service='regular'):
    return '/browse?town=%s&amp;service=%s' % (town.replace(' ', '+'), service)


# --- Household page ------------------------------------------------------------
def household_faqs(city, suburbs):
    return [
        ('Are there cleaners in %s on Match Maid?' % city,
         'Match Maid is new in %s and cleaners are joining now. Search your suburb to see exactly '
         'who covers it today - if nobody does yet, the search says so rather than showing you '
         'someone from across town.' % city),
        ('How much does a house cleaner cost in %s?' % city,
         'Every cleaner on Match Maid sets their own hourly rate and shows it before you get in '
         'touch, so you can compare before contacting anyone. A deep clean or an end-of-tenancy '
         'clean costs more than a regular one, because it takes longer and covers more.'),
        ('Are Match Maid cleaners vetted?',
         'Cleaners can add ID-verified, criminal-check and insured badges to their profile, so you '
         'can see who has been checked before you let anyone into your home. You always choose who '
         'to contact.'),
        ('Is Match Maid free for households?',
         'Yes - browsing, comparing and contacting cleaners is completely free for households. You '
         'arrange the clean and payment directly with your cleaner, and Match Maid never takes a '
         'commission on the job.'),
        ('Which %s suburbs are covered?' % city,
         'Cleaners choose the suburbs they travel to - %s and the rest. Because Match Maid is new '
         'in %s, coverage is still filling in, so search your own suburb to see who covers '
         'it.' % (', '.join(suburbs[:3]), city)),
    ]


def household_page(slug, city, region, towns, homes, local, suburbs):
    url = nz_url('/cleaners/%s' % slug)
    title = 'House cleaners in %s | Match Maid' % city
    desc = ('Match Maid is opening in %s. Find an independent local house cleaner, see their '
            'rate up front and contact the one you choose. Free for households.' % city)
    qa = household_faqs(city, suburbs)

    # No `offers`: there is no honest local price range to publish yet.
    ld_service = {
        '@context': 'https://schema.org', '@type': 'Service', 'serviceType': 'House cleaning',
        'provider': {'@type': 'Organization', 'name': 'Match Maid', 'url': nz_url('/')},
        'areaServed': {'@type': 'City', 'name': city, 'containedInPlace': {
            '@type': 'AdministrativeArea', 'name': region,
            'containedInPlace': {'@type': 'Country', 'name': 'New Zealand'}}},
        'description': 'Match Maid connects households in %s with independent local house '
                       'cleaners.' % city,
    }
    ld_faq = {'@context': 'https://schema.org', '@type': 'FAQPage',
              'mainEntity': [{'@type': 'Question', 'name': q,
                              'acceptedAnswer': {'@type': 'Answer', 'text': a}} for q, a in qa]}
    ld_crumb = {'@context': 'https://schema.org', '@type': 'BreadcrumbList', 'itemListElement': [
        {'@type': 'ListItem', 'position': 1, 'name': 'Match Maid', 'item': nz_url('/')},
        {'@type': 'ListItem', 'position': 2, 'name': 'Cleaners by area', 'item': nz_url('/cleaners')},
        {'@type': 'ListItem', 'position': 3, 'name': city, 'item': url},
    ]}

    faq_html = NL.join('          <div class="faq-item reveal"><h3>%s</h3><p>%s</p></div>'
                       % (esc(q), esc(a)) for q, a in qa)
    town_links = NL.join('            <a class="area-link" href="%s">Search %s</a>'
                         % (browse_link(t), esc(t)) for t in towns)

    body = (
        '    <main>' + NL +
        '      <nav class="crumbs container" aria-label="Breadcrumb">' + NL +
        '        <a href="/">Match Maid</a> <span aria-hidden="true">&rsaquo;</span> '
        '<a href="/cleaners">Cleaners by area</a> <span aria-hidden="true">&rsaquo;</span> '
        '<span aria-current="page">' + esc(city) + '</span>' + NL +
        '      </nav>' + NL +
        '      <section class="pitch-hero container hero-grid">' + NL +
        '        <div class="hero-copy">' + NL +
        '          <p class="eyebrow">' + esc(region) + ' &middot; Now opening</p>' + NL +
        '          <h1>House cleaners<br />in ' + esc(city) + '.</h1>' + NL +
        '          <p class="lede">' + NL +
        '            ' + esc(homes) + ' Match Maid is opening in ' + esc(city) + ', and local '
        'cleaners are joining now - each with their hourly rate shown up front. Search your '
        'suburb to see who covers it. Free for households, no middlemen.' + NL +
        '          </p>' + NL +
        '          <div class="hero-actions">' + NL +
        '            <a class="btn solid lg" href="' + browse_link(towns[0]) + '">Search ' +
        esc(city) + '</a>' + NL +
        '            <a class="btn outline lg" href="/cleaning-jobs/' + slug + '">I clean in ' +
        esc(city) + '</a>' + NL +
        '          </div>' + NL +
        '          <img class="trust-badges" src="/assets/brand/trust_badges.svg" alt="Cleaners '
        'can be verified, criminal checked and insured" />' + NL +
        '        </div>' + NL +
        '        <div class="hero-art"><img src="/assets/brand/hero_graphic.svg" alt="A Match Maid '
        'cleaner listing with reviews and a message button" /></div>' + NL +
        '      </section>' + NL + NL +
        '      <section class="section container secbg secbg-tint stagger">' + NL +
        '        <div class="reveal" style="margin-bottom:2.4rem">' + NL +
        '          <p class="eyebrow">Why Match Maid</p>' + NL +
        '          <h2 style="max-width:20ch">Hiring a cleaner in ' + esc(city) +
        ', without the runaround.</h2>' + NL +
        '        </div>' + NL +
        '        <div class="benefit-grid reveal">' + NL +
        '          <div class="benefit"><span class="b-mark">01 &middot; FREE</span><h3>Always '
        'free for you</h3><p>Search, compare and contact cleaners at no cost. We will only ever '
        'take a small monthly fee from cleaners, which keeps the service free for '
        'households.</p></div>' + NL +
        '          <div class="benefit"><span class="b-mark">02 &middot; TRANSPARENT</span>'
        '<h3>Rates up front</h3><p>Every cleaner&#39;s rate is shown before you get in touch. No '
        'quotes to chase.</p></div>' + NL +
        '          <div class="benefit"><span class="b-mark">03 &middot; YOUR PICK</span>'
        '<h3>Choose your own cleaner</h3><p>See reviews and verified badges, then pick the person '
        'who is the right fit for your home.</p></div>' + NL +
        '          <div class="benefit"><span class="b-mark">04 &middot; LOCAL</span><h3>Knows ' +
        esc(city) + '</h3><p>' + esc(local) + '</p></div>' + NL +
        '        </div>' + NL +
        '      </section>' + NL + NL +
        '      <section class="section container">' + NL +
        '        <p class="eyebrow reveal">Good to know</p>' + NL +
        '        <h2 class="reveal" style="margin-bottom:1.4rem">Cleaners in ' + esc(city) +
        ' - your questions</h2>' + NL +
        '        <div class="faq-list">' + NL + faq_html + NL + '        </div>' + NL +
        '        <p class="reveal" style="margin-top:1.4rem"><a href="/house-cleaning-prices">See '
        'what house cleaning costs across New Zealand</a>, and what actually changes the '
        'price.</p>' + NL +
        '      </section>' + NL + NL +
        '      <section class="section container secbg secbg-mist secbg-pad">' + NL +
        '        <p class="eyebrow reveal">Search</p>' + NL +
        '        <h2 class="reveal" style="margin-bottom:1rem">Find who covers your '
        'suburb</h2>' + NL +
        '        <p class="reveal" style="max-width:60ch">Cleaners set their own travel area, so '
        'the search only shows people who will actually come to your address.</p>' + NL +
        '        <div class="area-links reveal">' + NL + town_links + NL +
        '            <a class="area-link" href="/cleaners">All areas</a>' + NL +
        '        </div>' + NL +
        '      </section>' + NL + NL +
        # Supply is the whole problem in a new city, and the people reading this
        # page know the good local cleaners. Ask them.
        '      <section class="section container">' + NL +
        '        <p class="eyebrow reveal">Know a great cleaner?</p>' + NL +
        '        <h2 class="reveal" style="margin-bottom:1rem">Help us open ' + esc(city) +
        '</h2>' + NL +
        '        <p class="reveal" style="max-width:60ch">If you already have a cleaner you trust '
        'in ' + esc(city) + ', send them our page for cleaners. Listing is free while we build, '
        'they set their own rate and keep everything they earn.</p>' + NL +
        '        <div class="area-links reveal">' + NL +
        '            <a class="area-link" href="/cleaning-jobs/' + slug + '">Cleaning work in ' +
        esc(city) + '</a>' + NL +
        '            <a class="area-link" href="/end-of-tenancy-cleaning">End of tenancy '
        'cleaning</a>' + NL +
        '            <a class="area-link" href="/deep-cleaning">Deep cleaning</a>' + NL +
        '        </div>' + NL +
        '      </section>' + NL + NL
    )
    return (head(title, desc, url, [ld_service, ld_faq, ld_crumb]) + chrome_top() + body +
            chrome_bottom('Find your %s cleaner.' % city))


# --- Cleaner recruit page -------------------------------------------------------
def recruit_faqs(city):
    return [
        ('What does it cost to list on Match Maid?',
         'Nothing while we build up the network. After that it is a simple flat monthly fee - '
         'never a commission, so whatever you charge for a job is yours.'),
        ('Who sets the price?',
         'You do. You set an hourly rate for each type of clean you offer, and households see it '
         'before they contact you. There is a minimum, set at the adult minimum wage, so nobody '
         'can list below what the work is worth.'),
        ('How do I get my first clients in %s?' % city,
         'Households searching your suburbs see your listing and message you directly. New '
         'cleaners get a temporary lift in search while they earn their first reviews, and the '
         'more complete your profile - photo, bio, verified badges - the better it does.'),
        ('Do I have to take every enquiry?',
         'No. You choose the suburbs you travel to and the times you are free, and you can '
         'accept or decline any enquiry. Pause your listing whenever you are full.'),
        ('Is Match Maid running in %s already?' % city,
         'We are opening now. That means fewer cleaners listed than in Auckland or Christchurch - '
         'which is the best time to be one of them.'),
    ]


def recruit_page(slug, city, region, suburbs):
    url = nz_url('/cleaning-jobs/%s' % slug)
    title = 'Cleaning jobs in %s - list free, set your own rate | Match Maid' % city
    desc = ('Get local cleaning clients in %s. List your services on Match Maid, set your own '
            'hourly rate and keep 100%% - no commission. Free while we build.' % city)
    qa = recruit_faqs(city)
    ld_faq = {'@context': 'https://schema.org', '@type': 'FAQPage',
              'mainEntity': [{'@type': 'Question', 'name': q,
                              'acceptedAnswer': {'@type': 'Answer', 'text': a}} for q, a in qa]}
    ld_crumb = {'@context': 'https://schema.org', '@type': 'BreadcrumbList', 'itemListElement': [
        {'@type': 'ListItem', 'position': 1, 'name': 'Match Maid', 'item': nz_url('/')},
        {'@type': 'ListItem', 'position': 2, 'name': 'For cleaners', 'item': nz_url('/for-maids')},
        {'@type': 'ListItem', 'position': 3, 'name': 'Cleaning jobs in %s' % city, 'item': url},
    ]}
    faq_html = NL.join('          <div class="faq-item reveal"><h3>%s</h3><p>%s</p></div>'
                       % (esc(q), esc(a)) for q, a in qa)
    signup = '/login?role=maid&amp;mode=signup'

    top = (
        '  <body class="pitch-body role-maid">' + NL +
        '    <header class="pitch-top">' + NL +
        '      <a class="brand" href="/"><img class="brand-mark" src="/assets/logo-mark.svg" '
        'alt="Match Maid" /></a>' + NL +
        '      <div class="pitch-top-right">' + NL +
        '        <a class="ulink cross-link" href="/cleaners/' + slug + '">Need a clean?</a>' + NL +
        '        <a class="ulink" href="/for-maids">For cleaners</a>' + NL +
        '        <a class="btn sm" href="/login?role=maid">Log in</a>' + NL +
        '        <a class="btn sm solid create" href="' + signup + '">Create account</a>' + NL +
        '      </div>' + NL +
        '    </header>' + NL
    )
    body = (
        '    <main>' + NL +
        '      <nav class="crumbs container" aria-label="Breadcrumb">' + NL +
        '        <a href="/">Match Maid</a> <span aria-hidden="true">&rsaquo;</span> '
        '<a href="/for-maids">For cleaners</a> <span aria-hidden="true">&rsaquo;</span> '
        '<span aria-current="page">' + esc(city) + '</span>' + NL +
        '      </nav>' + NL +
        '      <section class="pitch-hero container">' + NL +
        '        <div class="hero-copy">' + NL +
        '          <p class="eyebrow">' + esc(region) + ' &middot; For cleaners</p>' + NL +
        '          <h1>Cleaning work<br />in ' + esc(city) + '.</h1>' + NL +
        '          <p class="lede">' + NL +
        '            Match Maid is opening in ' + esc(city) + '. List your cleaning services, set '
        'your own hourly rate, and get enquiries straight from households in the suburbs you '
        'choose - ' + esc(', '.join(suburbs[:3])) + ' or wherever you work. No commission, no '
        'bidding against other cleaners, and it is free while we build.' + NL +
        '          </p>' + NL +
        '          <div class="hero-actions">' + NL +
        '            <a class="btn solid lg" href="' + signup + '">List my services free</a>' + NL +
        '            <a class="btn outline lg" href="/for-maids">How it works</a>' + NL +
        '          </div>' + NL +
        '        </div>' + NL +
        '      </section>' + NL + NL +
        '      <section class="section container secbg secbg-tint stagger">' + NL +
        '        <div class="benefit-grid reveal">' + NL +
        '          <div class="benefit"><span class="b-mark">01 &middot; YOUR RATE</span><h3>You '
        'set the price</h3><p>Households see your rate up front. Nobody bids your work down, and '
        'search is not a race to be the cheapest.</p></div>' + NL +
        '          <div class="benefit"><span class="b-mark">02 &middot; 0%</span><h3>Keep '
        'everything you charge</h3><p>No commission on any job, ever. Customers pay you '
        'directly.</p></div>' + NL +
        '          <div class="benefit"><span class="b-mark">03 &middot; LOCAL</span><h3>Only '
        'your suburbs</h3><p>Pick the ' + esc(city) + ' suburbs you travel to and the times you '
        'are free. You only hear from households you can actually reach.</p></div>' + NL +
        '          <div class="benefit"><span class="b-mark">04 &middot; EARLY</span><h3>Get in '
        'first</h3><p>New cleaners get a temporary lift in search while they earn their first '
        'reviews - and in a new city, the first listings are the ones households find.</p></div>' + NL +
        '        </div>' + NL +
        '      </section>' + NL + NL +
        '      <section class="section container">' + NL +
        '        <p class="eyebrow reveal">Questions</p>' + NL +
        '        <h2 class="reveal" style="margin-bottom:1.4rem">Cleaning in ' + esc(city) +
        ' with Match Maid</h2>' + NL +
        '        <div class="faq-list">' + NL + faq_html + NL + '        </div>' + NL +
        '      </section>' + NL + NL +
        '      <section class="pitch-cta">' + NL +
        '        <div class="narrow reveal">' + NL +
        '          <p class="eyebrow">Takes about five minutes</p>' + NL +
        '          <h2>Start getting ' + esc(city) + ' clients.</h2>' + NL +
        '          <div class="hero-actions" style="justify-content:center; margin-top:2rem">' + NL +
        '            <a class="btn solid lg" href="' + signup + '">List my services free</a>' + NL +
        '          </div>' + NL +
        '        </div>' + NL +
        '      </section>' + NL +
        '    </main>' + NL + NL
    )
    # The shared footer, without its household CTA section (ours is above).
    bottom = chrome_bottom('')
    bottom = bottom[bottom.index('    </main>') + len('    </main>' + NL):]
    return head(title, desc, url, [ld_faq, ld_crumb]) + top + body + bottom


def build():
    written = []
    for d in ('cleaners', 'cleaning-jobs'):
        os.makedirs(os.path.join(ROOT, d), exist_ok=True)
    for slug, city, region, towns, homes, local, suburbs in OPENING:
        for d, html in (('cleaners', household_page(slug, city, region, towns, homes, local, suburbs)),
                        ('cleaning-jobs', recruit_page(slug, city, region, suburbs))):
            path = os.path.join(ROOT, d, slug + '.html')
            io.open(path, 'w', encoding='utf-8', newline='').write(html)
            written.append('%s/%s.html' % (d, slug))
    return written


if __name__ == '__main__':
    for w in build():
        print('built', w)
