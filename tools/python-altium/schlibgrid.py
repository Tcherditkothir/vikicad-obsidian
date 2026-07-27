#! /usr/bin/env python3
"""Rend une bibliothèque Altium .SchLib en planche-contact SVG (stdout).

Fichier à NOUS (pas dans python-altium amont) : il réutilise le parseur et
les handlers de dessin d'altium.py, mais lit la structure propre aux
bibliothèques : un storage OLE par composant (stream Data), et des broches
en records BINAIRES (type 1) là où les SchDoc les écrivent en texte.

Layout binaire des broches, validé sur les 5778 broches du stock (0 échec) :
    u8    recordid (=2)
    u8[4] inconnu (toujours 0)
    i16   OWNERPARTID
    u8    OWNERPARTDISPLAYMODE
    u8    SYMBOL_INNEREDGE
    u8    SYMBOL_OUTEREDGE
    u8    SYMBOL_INNER
    u8    SYMBOL_OUTER
    pascal DESCRIPTION
    u8    FORMALTYPE (=1)
    u8    ELECTRICAL
    u8    PINCONGLOMERATE
    u16   PINLENGTH
    i16   LOCATION.X
    i16   LOCATION.Y
    u32   COLOR
    pascal NAME
    pascal DESIGNATOR
    (queue ignorée — le record est encadré par sa longueur)

PARTCOUNT du record composant : SnapEDA écrit le compte brut, Altium écrit
parts+1 ; le nombre réel de parties = max(1, PARTCOUNT-1, max OWNERPARTID
observé). Chaque partie devient sa propre cellule de la grille.
"""

import struct
import sys
from math import ceil, sqrt
from warnings import warn

from olefile import OleFileIO

import altium
from altium import (
    INCH_SIZE, Object, Properties, Record,
    font_name, iter_fonts, iter_records, parse_properties,
)

LIBRARY_HEADER = \
    b"Protel for Windows - Schematic Library Editor Binary File Version 5.0"

PAD = 20          # marge autour du symbole dans sa cellule
MIN_CELL = 80     # cellule minimale (symbole vide ou minuscule)


class LibraryError(Exception):
    pass


def sanitize_ascii(raw):
    """handle_pin décode NAME/DESIGNATOR en ASCII strict : on assainit."""
    return bytes(c if c < 0x80 else 0x3F for c in raw)


def decode_binary_pin(data):
    """Record binaire de broche -> Properties comme handle_pin les attend."""
    pos = 0

    def u8():
        nonlocal pos
        v = data[pos]
        pos += 1
        return v

    def i16():
        nonlocal pos
        v = struct.unpack_from("<h", data, pos)[0]
        pos += 2
        return v

    def u16():
        nonlocal pos
        v = struct.unpack_from("<H", data, pos)[0]
        pos += 2
        return v

    def u32():
        nonlocal pos
        v = struct.unpack_from("<I", data, pos)[0]
        pos += 4
        return v

    def pascal():
        nonlocal pos
        n = data[pos]
        pos += 1
        s = data[pos:pos + n]
        if len(s) != n:
            raise LibraryError("chaine pascal hors du record de broche")
        pos += n
        return s

    if len(data) < 20 or u8() != 2:
        raise LibraryError("record binaire inattendu (pas une broche)")
    pos += 4  # inconnu, toujours 0
    ownerpartid = i16()
    displaymode = u8()
    inneredge = u8()
    outeredge = u8()
    u8()  # SYMBOL_INNER (jamais lu par handle_pin)
    u8()  # SYMBOL_OUTER
    desc = pascal()
    formal = u8()
    if formal != 1:
        raise LibraryError(
            "broche binaire de FORMALTYPE {} (layout inconnu)".format(formal))
    electrical = u8()
    conglomerate = u8()
    pinlength = u16()
    x = i16()
    y = i16()
    colour = u32()
    name = pascal()
    designator = pascal()

    obj = Properties()
    obj["RECORD"] = b"2"
    # 0 = hors partie : visible partout, comme -1
    part = -1 if ownerpartid <= 0 else ownerpartid
    obj["OWNERPARTID"] = format(part).encode("ascii")
    if displaymode:
        obj["OWNERPARTDISPLAYMODE"] = format(displaymode).encode("ascii")
    if inneredge:
        obj["SYMBOL_INNEREDGE"] = format(inneredge).encode("ascii")
    if outeredge:
        obj["SYMBOL_OUTEREDGE"] = format(outeredge).encode("ascii")
    if desc:
        obj["DESCRIPTION"] = sanitize_ascii(desc)
    obj["FORMALTYPE"] = b"1"
    obj["ELECTRICAL"] = format(electrical).encode("ascii")
    obj["PINCONGLOMERATE"] = format(conglomerate).encode("ascii")
    obj["PINLENGTH"] = format(pinlength).encode("ascii")
    obj["LOCATION.X"] = format(x).encode("ascii")
    obj["LOCATION.Y"] = format(y).encode("ascii")
    if colour:
        obj["COLOR"] = format(colour & 0xFFFFFF).encode("ascii")
    obj["NAME"] = sanitize_ascii(name)
    obj["DESIGNATOR"] = sanitize_ascii(designator)
    return obj


def read_component(stream):
    """Stream Data d'un composant -> arbre d'objets (racine = composant)."""
    records = iter_records(stream)
    objects = list()
    for header in records:
        [rtype, length] = header
        if rtype == 1:
            data = stream.read(length)
            properties = decode_binary_pin(data)
        else:
            properties = parse_properties(stream, header)
            if properties is None:
                continue
        obj = Object(properties=properties)
        if not objects:
            if properties.get_int("RECORD") != Record.COMPONENT:
                raise LibraryError("le stream Data ne commence pas "
                    "par un record composant")
            objects.append(obj)
            continue
        objects[obj.properties.get_int("OWNERINDEX")].children.append(obj)
        objects.append(obj)
    if not objects:
        raise LibraryError("stream Data vide")
    return objects[0]


def read_library(filename):
    """Lit un .SchLib -> (header, [composants], storage_stream, fichiers)."""
    file = open(filename, "rb")
    try:
        ole = OleFileIO(file)
    except Exception:
        raise LibraryError("pas un fichier OLE (SchLib attendu)")

    if not ole.exists("FileHeader"):
        raise LibraryError("pas de stream FileHeader (SchLib attendu)")
    stream = ole.openstream("FileHeader")
    records = iter_records(stream)
    header = parse_properties(stream, next(records))
    if header.get("HEADER") != LIBRARY_HEADER:
        raise LibraryError("pas une bibliotheque SchLib "
            "(en-tete : {})".format(header.get("HEADER")))

    # Ordre officiel des composants, pour une grille stable
    order = dict()
    for i in range(header.get_int("COMPCOUNT")):
        ref = header.get("LIBREF{}".format(i))
        if ref is not None:
            order[ref] = i

    storage_names = sorted(set(entry[0] for entry in ole.listdir()))
    components = list()
    for name in storage_names:
        if name in ("FileHeader", "Storage", "SectionKeys"):
            continue
        data_name = name + "/Data"
        if not ole.exists(data_name):
            continue
        try:
            component = read_component(ole.openstream(data_name))
        except LibraryError as err:
            warn("composant {!r} illisible : {}".format(name, err))
            continue
        ref = component.properties.get("LIBREFERENCE", name.encode("ascii",
            "replace"))
        components.append((order.get(ref, len(order)), ref, component))
    components.sort(key=lambda entry: (entry[0], entry[1]))
    components = [entry[2] for entry in components]
    if not components:
        raise LibraryError("aucun composant dans la bibliotheque")

    # Stream Storage (images incorporees), meme lecture que altium.read()
    storage_stream = None
    storage_files = dict()
    if ole.exists("Storage"):
        storage_stream = ole.openstream("Storage")
        records = iter_records(storage_stream)
        first = parse_properties(storage_stream, next(records))
        first.check("HEADER", b"Icon storage")
        for [rtype, length] in records:
            if rtype != 1:
                continue
            head = storage_stream.read(1)
            if head != b"\xD0":
                continue
            [length] = storage_stream.read(1)
            filename_ = storage_stream.read(length)
            storage_files.setdefault(filename_, storage_stream.tell())
    return (header, components, storage_stream, storage_files)


def part_count(component):
    """Nombre reel de parties (voir docstring du module)."""
    declared = component.properties.get_int("PARTCOUNT")
    seen = 0
    stack = list(component.children)
    while stack:
        obj = stack.pop()
        stack.extend(obj.children)
        part = obj.properties.get_int("OWNERPARTID")
        if part > 0:
            seen = max(seen, part)
    return max(1, declared - 1, seen)


def visible_in_part(obj, part, displaymode):
    properties = obj.properties
    owner = properties.get("OWNERPARTID", b"-1")
    if owner not in (b"-1", format(part).encode("ascii")):
        return False
    if properties.get_int("OWNERPARTDISPLAYMODE") != displaymode:
        return False
    return True


def component_bbox(component, part):
    """Emprise (approchee) d'une partie : geometrie + broches + textes."""
    displaymode = component.properties.get_int("DISPLAYMODE")
    points = list()

    def add(x, y):
        points.append((x, y))

    def scan(obj):
        properties = obj.properties
        record = properties.get_int("RECORD")
        if record in (Record.IMPLEMENTATION_LIST, Record.IMPLEMENTATION,
                46, 47, 48):
            return
        if not visible_in_part(obj, part, displaymode):
            return
        hidden = properties.get("ISHIDDEN") == b"T"
        location = None
        if properties.get("LOCATION.X") is not None:
            location = (properties.get_int("LOCATION.X"),
                properties.get_int("LOCATION.Y"))
        if hidden:
            pass
        elif record == Record.PIN:
            length = properties.get_int("PINLENGTH")
            rotation = properties.get_int("PINCONGLOMERATE") & 3
            (dx, dy) = ((1, 0), (0, 1), (-1, 0), (0, -1))[rotation]
            (x, y) = location
            add(x, y)
            add(x + dx * length, y + dy * length)
        else:
            if location is not None:
                add(*location)
            if properties.get("CORNER.X") is not None:
                add(properties.get_int("CORNER.X"),
                    properties.get_int("CORNER.Y"))
            for i in range(properties.get_int("LOCATIONCOUNT")):
                n = format(1 + i)
                add(properties.get_int("X" + n), properties.get_int("Y" + n))
            radius = properties.get_int("RADIUS")
            if radius and location is not None:
                second = properties.get_int("SECONDARYRADIUS") or radius
                (x, y) = location
                add(x - radius, y - second)
                add(x + radius, y + second)
            text = properties.get("TEXT")
            if text and location is not None and record in (
                    Record.LABEL, Record.PARAMETER, Record.DESIGNATOR):
                (x, y) = location
                add(x + 6 * len(text), y + 10)
        for child in obj.children:
            scan(child)

    for child in component.children:
        scan(child)
    if not points:
        return (0, 0, 0, 0)
    xs = tuple(point[0] for point in points)
    ys = tuple(point[1] for point in points)
    return (min(xs), min(ys), max(xs), max(ys))


class render_library(altium.render):
    """Planche-contact : reutilise les handlers de dessin de altium.render,
    mais remplace entierement sa mise en page (pas de feuille, une grille).
    """

    def __init__(self, filename, Renderer):
        [header, components, storage_stream, storage_files] = \
            read_library(filename)
        self.storage_stream = storage_stream
        self.storage_files = storage_files
        self.files_used = set()
        self.filename = filename
        self.date = None

        # Une cellule par (composant, partie)
        cells = list()
        for component in components:
            parts = part_count(component)
            ref = component.properties.get("LIBREFERENCE", b"?")
            ref = ref.decode("windows-1252", "replace")
            desc = component.properties.get("COMPONENTDESCRIPTION", b"")
            desc = desc.decode("windows-1252", "replace")
            for part in range(1, 1 + parts):
                title = ref
                if parts > 1:
                    title += " ({}/{})".format(part, parts)
                cells.append(dict(component=component, part=part,
                    title=title, desc=desc,
                    bbox=component_bbox(component, part)))

        width = max(max(cell["bbox"][2] - cell["bbox"][0] for cell in cells),
            MIN_CELL)
        height = max(max(cell["bbox"][3] - cell["bbox"][1] for cell in cells),
            MIN_CELL)
        cell_w = width + 2 * PAD
        cell_h = height + 2 * PAD
        # Titres a l'echelle de la cellule : lisibles en survol meme quand un
        # gros composant impose des cellules geantes a toute la grille.
        title_size = min(24, max(9, cell_w / 28))
        desc_size = title_size * 0.78
        title_band = title_size * 3.2
        pitch_h = cell_h + title_band
        columns = ceil(sqrt(len(cells)))
        rows = ceil(len(cells) / columns)
        total = (columns * cell_w, rows * pitch_h)

        self.renderer = Renderer(total, "in", 1 / INCH_SIZE,
            margin=10, line=1, down=-1, textbottom=True)
        fonts = tuple(iter_fonts(header))
        for font in fonts:
            fontsize = font["line"] * 0.875
            self.renderer.addfont(font_name(font["id"]), fontsize,
                font["family"], italic=font["italic"], bold=font["bold"],
                underline=font["underline"])
        self.renderer.addfont("schlibtitle", title_size, "sans-serif",
            bold=True)
        self.renderer.addfont("schlibdesc", desc_size, "sans-serif",
            italic=True)
        if fonts:
            self.renderer.setdefaultfont(font_name(fonts[0]["id"]))
        else:
            self.renderer.setdefaultfont("schlibtitle")
        self.renderer.start()
        self.renderer.addobjects(
            (altium.gnd, altium.rail, altium.arrowconn, altium.dchevron,
                altium.nc, altium.clock))

        frame_colour = (0.72, 0.72, 0.72)
        for [index, cell] in enumerate(cells):
            column = index % columns
            row = index // columns
            x0 = column * cell_w
            y_top = total[1] - row * pitch_h
            y_bottom = y_top - cell_h

            self.renderer.rectangle((x0 + 1, y_bottom), (x0 + cell_w - 1,
                y_top), width=0.4, outline=frame_colour)

            component = cell["component"]
            component.properties["CURRENTPARTID"] = \
                format(cell["part"]).encode("ascii")
            (min_x, min_y, max_x, max_y) = cell["bbox"]
            offset = (
                x0 + PAD - min_x + (width - (max_x - min_x)) / 2,
                y_bottom + PAD - min_y + (height - (max_y - min_y)) / 2,
            )
            with self.renderer.view(offset=offset) as view:
                outer = self.renderer
                self.renderer = view
                try:
                    self.handle_children([component])
                except Exception as err:
                    warn("rendu de {!r} partie {} : {}".format(cell["title"],
                        cell["part"], err))
                finally:
                    self.renderer = outer

            centre = x0 + cell_w / 2
            title = cell["title"]
            name_max = max(12, int(cell_w / (0.62 * title_size)))
            if len(title) > name_max:
                title = title[:name_max - 1] + "\N{HORIZONTAL ELLIPSIS}"
            self.renderer.text(title, (centre, y_bottom - 1.4 * title_size),
                horiz=self.renderer.CENTRE, font="schlibtitle")
            desc = cell["desc"]
            if desc:
                desc_max = max(16, int(cell_w / (0.58 * desc_size)))
                if len(desc) > desc_max:
                    desc = desc[:desc_max - 1] + "\N{HORIZONTAL ELLIPSIS}"
                self.renderer.text(desc, (centre,
                    y_bottom - 1.4 * title_size - 1.4 * desc_size),
                    horiz=self.renderer.CENTRE, font="schlibdesc")

        self.renderer.finish()


def main():
    from argparse import ArgumentParser
    from importlib import import_module
    parser = ArgumentParser(description="Planche-contact SVG d'un .SchLib")
    parser.add_argument("file")
    parser.add_argument("--renderer", choices={"svg", "tk"}, default="svg")
    args = parser.parse_args()
    renderer = import_module("." + args.renderer, "vector")
    try:
        render_library(args.file, renderer.Renderer)
    except LibraryError as err:
        print("schlibgrid:", err, file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
