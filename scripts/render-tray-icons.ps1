[CmdletBinding()]
param([string]$OutputDirectory = (Join-Path $PSScriptRoot '../BridgeTray/Assets'))

$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
function C([string]$hex) { [Drawing.ColorTranslator]::FromHtml($hex) }
function Brush([string]$hex) { [Drawing.SolidBrush]::new((C $hex)) }
function Round([float]$x,[float]$y,[float]$w,[float]$h,[float]$r) {
    $p=[Drawing.Drawing2D.GraphicsPath]::new()
    $d=$r*2
    $p.AddArc($x,$y,$d,$d,180,90)
    $p.AddArc($x+$w-$d,$y,$d,$d,270,90)
    $p.AddArc($x+$w-$d,$y+$h-$d,$d,$d,0,90)
    $p.AddArc($x,$y+$h-$d,$d,$d,90,90)
    $p.CloseFigure()
    return $p
}
function Box($g,[string]$color,[float]$x,[float]$y,[float]$w,[float]$h,[float]$r) {
    $p=Round $x $y $w $h $r
    $b=Brush $color
    try { $g.FillPath($b,$p) } finally { $p.Dispose();$b.Dispose() }
}
function Poly($g,[string]$color,[double[]]$xy,[string]$stroke='', [float]$sw=1.0) {
    $points=[Drawing.PointF[]]@(for ($i=0;$i -lt $xy.Count;$i+=2) { [Drawing.PointF]::new($xy[$i],$xy[$i+1]) })
    $b=Brush $color
    try { $g.FillPolygon($b,$points) } finally { $b.Dispose() }
    if ($stroke) {
        $p=[Drawing.Pen]::new((C $stroke),$sw)
        $p.LineJoin=[Drawing.Drawing2D.LineJoin]::Round
        try { $g.DrawPolygon($p,$points) } finally { $p.Dispose() }
    }
}
function Prompt($g,[string]$color,[float]$x,[float]$y,[float]$scale=1.0) {
    $state=$g.Save()
    $pen=[Drawing.Pen]::new((C $color),4)
    $pen.StartCap=$pen.EndCap=[Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin=[Drawing.Drawing2D.LineJoin]::Round
    try {
        $g.TranslateTransform($x,$y)
        $g.ScaleTransform($scale,$scale)
        $g.DrawLines($pen,[Drawing.PointF[]]@([Drawing.PointF]::new(1,1),[Drawing.PointF]::new(7,6),[Drawing.PointF]::new(1,11)))
        $g.DrawLine($pen,12.5,11,20,11)
    } finally { $pen.Dispose(); $g.Restore($state) }
}

function DrawApproved($g,[bool]$badge) {
    Box $g '#319EFA' 1 1 62 62 14
    Box $g '#146FDB' 3 3 58 58 12
    Poly $g '#F6FBFF' @(9,24,56,8,48,48,32,37,22,43,21,32)
    Poly $g '#A4DFFF' @(21,32,49,15,32,37,22,43)
    Poly $g '#185EB5' @(21,32,49,15,25,37,22,43)
    Box $g '#78C6FA' 3 38 32 24 6
    Box $g '#142B4A' 4 39 30 22 5
    Prompt $g '#E6F7FF' 9 44 0.94
    if ($badge) {
        $ring=Brush '#102C50'
        $dot=Brush '#FFC149'
        try { $g.FillEllipse($ring,1,1,24,24); $g.FillEllipse($dot,4,4,18,18) }
        finally { $ring.Dispose();$dot.Dispose() }
    }
}
function Frame([int]$size,[bool]$badge) {
    $hi=[Drawing.Bitmap]::new($size*4,$size*4,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $out=[Drawing.Bitmap]::new($size,$size,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g=[Drawing.Graphics]::FromImage($hi)
    $down=[Drawing.Graphics]::FromImage($out)
    $stream=[IO.MemoryStream]::new()
    try {
        $g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.ScaleTransform($size/16,$size/16)
        DrawApproved $g $badge
        $down.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $down.PixelOffsetMode=[Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $down.DrawImage($hi,[Drawing.Rectangle]::new(0,0,$size,$size))
        $out.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
        return ,$stream.ToArray()
    } finally { $stream.Dispose();$g.Dispose();$down.Dispose();$hi.Dispose();$out.Dispose() }
}
function WriteIcon([string]$name,[bool]$badge) {
    $sizes=16,20,24,32,40,48,64,128,256
    $images=@(foreach($s in $sizes){ ,(Frame $s $badge) })
    $dest=Join-Path $OutputDirectory $name
    $writer=[IO.BinaryWriter]::new([IO.File]::Create($dest))
    try {
        $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
        $offset=6+16*$sizes.Count
        for ($i=0;$i -lt $sizes.Count;$i++) {
            $encodedSize=[byte]($sizes[$i] % 256)
            $writer.Write($encodedSize); $writer.Write($encodedSize)
            $writer.Write([byte]0); $writer.Write([byte]0)
            $writer.Write([uint16]1); $writer.Write([uint16]32)
            $writer.Write([uint32]$images[$i].Length); $writer.Write([uint32]$offset)
            $offset+=$images[$i].Length
        }
        foreach($img in $images){ $writer.Write([byte[]]$img) }
    } finally { $writer.Dispose() }
}
WriteIcon 'bridge-tray.ico' $false
WriteIcon 'bridge-update.ico' $true
